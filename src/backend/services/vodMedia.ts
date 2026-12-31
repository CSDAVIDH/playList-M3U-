import 'server-only';

import { createHash } from 'node:crypto';
import { getRemote, RemoteResponse } from '../integrations/remote';
import { rewriteVodPlaylist } from './vodProxy';

const maxBytes = 3 * 1024 * 1024;
const maxSegmentBytes = 16 * 1024 * 1024;
export class VodMediaError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string, public readonly retryAfter?: string) {
    super(message);
  }
}
export const referenceFingerprint = (url: string) => createHash('sha256').update(url).digest('hex').slice(0, 16);
type RangeRequest = { header: string; start?: number; end?: number; suffix?: number };

function parseRange(value: string | null): RangeRequest | undefined {
  if (!value) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) throw new VodMediaError(400, 'invalid_range', 'Rango no admitido.');
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix < 1 || suffix > maxBytes) throw new VodMediaError(400, 'invalid_range', 'Rango no admitido.');
    return { header: `bytes=-${suffix}`, suffix };
  }
  const start = Number(match[1]);
  const requestedEnd = match[2] ? Number(match[2]) : start + maxBytes - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd) || requestedEnd < start || start > Number.MAX_SAFE_INTEGER - maxBytes) {
    throw new VodMediaError(400, 'invalid_range', 'Rango no admitido.');
  }
  const end = Math.min(requestedEnd, start + maxBytes - 1);
  return { header: `bytes=${start}-${end}`, start, end };
}

function contentRange(response: RemoteResponse): { start: number; end: number; total: number } {
  const header = response.headers?.['content-range'];
  const match = typeof header === 'string' ? /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(header) : null;
  if (!match) throw new VodMediaError(502, 'upstream_range', 'La fuente no proporcionó un rango válido.');
  const [start, end, total] = match.slice(1).map(Number);
  if (![start, end, total].every(Number.isSafeInteger) || start > end || end >= total || end - start + 1 !== response.body.length) {
    throw new VodMediaError(502, 'upstream_range', 'La fuente proporcionó un rango incompleto.');
  }
  return { start, end, total };
}

export async function serveVodMedia(
  request: Request,
  url: string,
  get: (target: string, signal: AbortSignal, limit: number, range?: string) => Promise<RemoteResponse> = getRemote,
  makeReference?: (url: string, index: number) => string,
  signal: AbortSignal = AbortSignal.timeout(20000),
): Promise<Response> {
  const requested = parseRange(request.headers.get('range'));
  const response = await get(url, signal, maxBytes, requested?.header);
  if ([400, 403, 404, 410, 416, 429, 503].includes(response.status)) {
    const retry = response.headers?.['retry-after'];
    const headers = new Headers({ 'X-M3UA-Error': 'upstream_http', 'Cache-Control': 'no-store' });
    if ((response.status === 429 || response.status === 503) && typeof retry === 'string' && retry.length <= 128) headers.set('Retry-After', retry);
    const unsatisfied = response.headers?.['content-range'];
    if (response.status === 416 && typeof unsatisfied === 'string' && /^bytes \*\/\d+$/.test(unsatisfied)) headers.set('Content-Range', unsatisfied);
    return new Response(response.status === 429 ? 'El proveedor ha limitado las solicitudes.' : 'El proveedor rechazó la solicitud multimedia.', {
      status: response.status, headers,
    });
  }
  if (response.status !== 200 && response.status !== 206) throw new VodMediaError(502, 'upstream_http', 'La fuente no está disponible.');
  if (response.truncated) throw new VodMediaError(502, 'upstream_size', 'La respuesta supera el límite permitido.');
  const range = response.status === 206 ? contentRange(response) : undefined;
  if (requested && response.status === 200 && (requested.suffix || requested.start !== 0)) throw new VodMediaError(502, 'upstream_range', 'La fuente no admite este rango.');
  if (requested?.start !== undefined && range && range.start !== requested.start) throw new VodMediaError(502, 'upstream_range', 'La fuente devolvió otro rango.');
  if (requested?.end !== undefined && range && range.end > requested.end) throw new VodMediaError(502, 'upstream_range', 'La fuente devolvió otro rango.');
  if (requested?.suffix && range && (range.end !== range.total - 1 || response.body.length > requested.suffix)) throw new VodMediaError(502, 'upstream_range', 'La fuente devolvió otro rango.');

  const textStart = response.body.toString('utf8', 0, 16).replace(/^\uFEFF/, '');
  if (textStart.startsWith('#EXTM3U')) {
    if ((requested && requested.start !== 0) || response.body.length > 512 * 1024 || (range && range.total !== response.body.length)) throw new VodMediaError(502, 'manifest_incomplete', 'Manifiesto HLS incompleto.');
    const manifest = rewriteVodPlaylist(response.body.toString('utf8'), response.url, makeReference);
    return new Response(manifest, {
      headers: { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' },
    });
  }

  const type = response.headers?.['content-type']?.split(';')[0].trim().toLowerCase() || '';
  if (type === 'text/html' || type === 'application/json') {
    throw new VodMediaError(502, 'upstream_mime', 'El origen no devolvió contenido multimedia.');
  }
  const path = new URL(response.url).pathname.toLowerCase();
  const fallbackType = /\.(mp4|m4v)$/.test(path) ? 'video/mp4'
    : path.endsWith('.mov') ? 'video/quicktime' : path.endsWith('.webm') ? 'video/webm'
      : path.endsWith('.ts') ? 'video/mp2t' : 'application/octet-stream';
  const safeType = /^(video\/(mp4|webm|mp2t|quicktime)|audio\/(aac|mpeg|mp4|ogg))$/.test(type) ? type : fallbackType;
  const headers = new Headers({
    'Content-Type': safeType, 'Content-Length': String(response.body.length),
    'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cross-Origin-Resource-Policy': 'same-origin',
  });
  if (!requested && range && (range.start !== 0 || range.total !== response.body.length)) {
    const etag = response.headers?.etag;
    if (!path.endsWith('.ts') || range.start !== 0 || range.total > maxSegmentBytes ||
        range.end !== maxBytes - 1 || typeof etag !== 'string' || !/^"[^"]+"$/.test(etag)) {
      throw new VodMediaError(502, 'upstream_range', 'El segmento supera el límite permitido o no se puede validar.');
    }
    headers.set('Content-Length', String(range.total));
    const controller = new AbortController();
    const streamSignal = AbortSignal.any([signal, request.signal, controller.signal]);
    const finalUrl = response.url;
    let offset = response.body.length;
    let first: Buffer | undefined = response.body;
    const stream = new ReadableStream<Uint8Array>({
      async pull(output) {
        try {
          if (streamSignal.aborted) throw new Error('Transferencia cancelada.');
          if (first) {
            output.enqueue(first);
            first = undefined;
          } else if (offset < range.total) {
            const end = Math.min(offset + maxBytes - 1, range.total - 1);
            const next = await get(url, streamSignal, maxBytes, `bytes=${offset}-${end}`);
            const nextType = next.headers?.['content-type']?.split(';')[0].trim().toLowerCase() || '';
            if (next.status !== 206 || next.truncated || next.url !== finalUrl || next.headers?.etag !== etag || nextType !== type) {
              throw new Error('El segmento ha cambiado o el origen rechazó el rango.');
            }
            const part = contentRange(next);
            if (part.start !== offset || part.end !== end || part.total !== range.total) {
              throw new Error('El origen devolvió un rango de segmento inválido.');
            }
            offset += next.body.length;
            output.enqueue(next.body);
          }
          if (!first && offset === range.total) output.close();
        } catch {
          if (!streamSignal.aborted) console.error('No se pudo completar la transferencia del segmento HLS.');
          output.error(new Error('No se pudo completar la transferencia del segmento HLS.'));
        }
      },
      cancel() { controller.abort(); first = undefined; },
    }, { highWaterMark: 0 });
    return new Response(stream, { status: 200, headers });
  }
  if (requested && range) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${range.total}`);
  return new Response(new Uint8Array(response.body), { status: requested && range ? 206 : 200, headers });
}

export async function resolveVodReference(
  root: string,
  referencesToResolve: { index: number; fingerprint: string }[],
  get: (target: string, signal: AbortSignal, limit: number) => Promise<RemoteResponse> = getRemote,
  signal: AbortSignal = AbortSignal.timeout(8000),
): Promise<string> {
  if (referencesToResolve.length > 4 || referencesToResolve.some(({ index, fingerprint }) =>
    !Number.isInteger(index) || index < 0 || index >= 10000 || !/^[a-f0-9]{16}$/.test(fingerprint))) {
    throw new Error('Referencia multimedia inválida.');
  }
  let url = root;
  for (const { index, fingerprint } of referencesToResolve) {
    const response = await get(url, signal, 512 * 1024);
    if ([400, 403, 404, 410, 416, 429, 503].includes(response.status)) {
      const retry = response.headers?.['retry-after'];
      throw new VodMediaError(response.status, 'upstream_http', 'No se pudo acceder al manifiesto del proveedor.',
        (response.status === 429 || response.status === 503) && typeof retry === 'string' && retry.length <= 128 ? retry : undefined);
    }
    const completeRange = response.status === 206 && response.headers?.['content-range'] === `bytes 0-${response.body.length - 1}/${response.body.length}`;
    if ((response.status !== 200 && !completeRange) || response.truncated) throw new Error('Manifiesto HLS incompleto.');
    const references: string[] = [];
    rewriteVodPlaylist(response.body.toString('utf8'), response.url, reference => {
      references.push(reference);
      return '/api/vod/media';
    });
    if (index >= references.length) throw new Error('Referencia multimedia inexistente.');
    url = references[index];
    if (referenceFingerprint(url) !== fingerprint) throw new Error('El manifiesto HLS ha cambiado.');
  }
  return url;
}
