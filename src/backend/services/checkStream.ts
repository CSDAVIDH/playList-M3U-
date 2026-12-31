import 'server-only';

import { Availability } from '../../shared/availability';
import { getRemote, RemoteResponse, retryAfterDeadline } from '../integrations/remote';
export type { RemoteResponse } from '../integrations/remote';

function looksLikeMedia(data: Buffer): boolean {
  if (data.length >= 376 && data[0] === 0x47 && data[188] === 0x47) return true;
  if (data.length >= 12 && ['ftyp', 'styp', 'moof', 'moov'].includes(data.toString('ascii', 4, 8))) return true;
  if (data.length >= 3 && data.toString('ascii', 0, 3) === 'ID3') return true;
  if (data.length >= 4 && data[0] === 0xff && (data[1] & 0xe6) === 0xe2 &&
      (data[2] & 0xf0) !== 0xf0 && (data[2] & 0x0c) !== 0x0c) return true;
  return data.length >= 2 && data[0] === 0xff && (data[1] & 0xf6) === 0xf0;
}

class StreamHttpError extends Error {
  retryAt?: number;
  constructor(response: RemoteResponse) {
    super(`HTTP ${response.status}`);
    const header = response.headers?.['retry-after'];
    if (typeof header === 'string') this.retryAt = retryAfterDeadline(header, Date.now());
  }
}

export async function inspectHls(
  url: string,
  signal: AbortSignal,
  get: (target: string, signal: AbortSignal, limit: number) => Promise<RemoteResponse> = getRemote,
): Promise<Omit<Availability, 'checkedAt'>> {
  let manifestUrl = url;
  for (let depth = 0; depth < 3; depth++) {
    const response = await get(manifestUrl, signal, 512 * 1024);
    if (depth === 0 && response.status === 410 && response.url === new URL(url).href) {
      return { status: 'inactive', detail: 'El servidor indica que el flujo fue retirado (HTTP 410).' };
    }
    if (response.status < 200 || response.status >= 300) throw new StreamHttpError(response);
    if (response.truncated) throw new Error('Lista HLS incompleta o demasiado grande');
    if (response.status === 206) {
      const contentRange = response.headers?.['content-range'];
      const match = typeof contentRange === 'string' ? /^bytes 0-(\d+)\/(\d+)$/i.exec(contentRange) : null;
      if (!match || Number(match[1]) + 1 !== Number(match[2]) || response.body.length !== Number(match[2])) {
        throw new Error('Lista HLS parcial o sin tamaño confirmado');
      }
    }
    const lines = response.body.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/).map(line => line.trim());
    if (lines[0] !== '#EXTM3U') throw new Error('No se pudo validar una lista HLS');
    if (lines.some(line => /^#EXT-X-(?:SESSION-)?KEY:/i.test(line) && !/METHOD=NONE(?:,|$)/i.test(line))) {
      throw new Error('No se puede verificar un segmento cifrado');
    }
    const masterIndex = lines.findIndex(line => line.startsWith('#EXT-X-STREAM-INF:'));
    if (masterIndex >= 0) {
      const variant = lines.slice(masterIndex + 1).find(line => line && !line.startsWith('#'));
      if (!variant) throw new Error('Lista HLS principal sin variante');
      manifestUrl = new URL(variant, response.url).href;
      continue;
    }
    const segmentIndex = lines.findIndex(line => line.startsWith('#EXTINF:'));
    const segment = segmentIndex >= 0 ? lines.slice(segmentIndex + 1).find(line => line && !line.startsWith('#')) : undefined;
    if (!segment) throw new Error('Lista HLS sin segmentos disponibles');
    const media = await get(new URL(segment, response.url).href, signal, 4096);
    if (media.status !== 200 && media.status !== 206) throw new StreamHttpError(media);
    if (!looksLikeMedia(media.body)) throw new Error('No se pudo validar el segmento');
    return { status: 'active', detail: 'Lista HLS y segmento multimedia verificados desde el servidor.' };
  }
  throw new Error('Demasiadas listas HLS anidadas');
}

export async function inspectLive(
  url: string,
  signal: AbortSignal,
  get: (target: string, signal: AbortSignal, limit: number) => Promise<RemoteResponse> =
    (target, activeSignal, limit) => getRemote(target, activeSignal, limit, undefined, 0, undefined, undefined, { connectTimeoutMs: 5000, honorRetryAfter: true }),
): Promise<Omit<Availability, 'checkedAt'>> {
  const response = await get(url, signal, 4096);
  if (response.status === 410 && response.url === new URL(url).href) {
    return { status: 'inactive', detail: 'El servidor indica que el flujo fue retirado (HTTP 410).' };
  }
  if (response.status !== 200 && response.status !== 206) throw new StreamHttpError(response);
  if (response.status === 206 && !/^bytes 0-\d+\/(?:\d+|\*)$/i.test(String(response.headers?.['content-range'] || ''))) {
    throw new Error('Respuesta parcial sin rango inicial confirmado.');
  }
  const type = response.headers?.['content-type']?.split(';')[0].trim().toLowerCase();
  if (type === 'text/html' || type === 'application/json') throw new Error('El origen no devolvió contenido multimedia.');
  if (response.body.toString('utf8', 0, 16).replace(/^\uFEFF/, '').startsWith('#EXTM3U')) {
    const range = typeof response.headers?.['content-range'] === 'string'
      ? /^bytes 0-\d+\/(\d+)$/i.exec(response.headers['content-range']) : null;
    let first = !response.truncated && (response.status !== 206 || !!range && Number(range[1]) === response.body.length);
    return inspectHls(url, signal, (target, activeSignal, limit) => {
      if (first) { first = false; return Promise.resolve(response); }
      return get(target, activeSignal, limit);
    });
  }
  if (!looksLikeMedia(response.body) && !response.body.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) {
    throw new Error('Formato o contenido multimedia sin confirmar.');
  }
  return { status: 'active', detail: 'Cabecera multimedia verificada desde el servidor; la reproducción en navegador no se ha comprobado.' };
}

export async function runStreamCheck(inspect: (signal: AbortSignal) => Promise<Omit<Availability, 'checkedAt'>>, options?: { timeoutMs?: number; retryDelayMs?: number }): Promise<Availability> {
  const configured = Number(process.env.STREAM_CHECK_TIMEOUT_MS || 8000);
  const timeout = options?.timeoutMs ?? (Number.isFinite(configured) ? Math.min(12000, Math.max(2000, configured)) : 8000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const started = Date.now();
  let detail = 'No se pudo determinar la disponibilidad.';
  let inactiveCount = 0;
  let unreachableCount = 0;
  let retryAt: number | undefined;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result = await inspect(controller.signal);
        if (result.status === 'inactive' && ++inactiveCount < 2) {
          detail = 'El origen indicó contenido retirado, pero falta confirmarlo.';
        } else return { ...result, checkedAt: new Date().toISOString(), durationMs: Date.now() - started };
      } catch (error) {
        detail = controller.signal.aborted ? 'Tiempo de espera agotado.' : error instanceof Error ? error.message : detail;
        if (controller.signal.aborted) break;
        if (error instanceof Error && 'code' in error && typeof error.code === 'string' &&
            ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH'].includes(error.code)) {
          unreachableCount++;
        }
        if (error instanceof StreamHttpError) retryAt = error.retryAt;
        if (/^(?:URL no permitida|Dirección no pública|Destino no permitido)/.test(detail)) break;
      }
      if (attempt === 0 && options?.retryDelayMs) {
        const delay = Math.max(options.retryDelayMs, (retryAt || 0) - Date.now());
        if (Date.now() + delay >= started + timeout) {
          if (retryAt) detail += ' · Reintento aplazado por Retry-After.';
          break;
        }
        await new Promise<void>(resolve => {
          const wait = setTimeout(() => { controller.signal.removeEventListener('abort', abort); resolve(); }, delay);
          const abort = () => { clearTimeout(wait); resolve(); };
          if (controller.signal.aborted) abort();
          else controller.signal.addEventListener('abort', abort, { once: true });
        });
        if (controller.signal.aborted) { detail = 'Tiempo de espera agotado.'; break; }
      }
    }
    return { status: 'unknown', detail, checkedAt: new Date().toISOString(), durationMs: Date.now() - started,
      ...(unreachableCount === 2 ? { failureKind: 'unreachable' as const } : {}) };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkStream(url: string): Promise<Availability> {
  return runStreamCheck(signal => inspectLive(url, signal), { timeoutMs: 15000, retryDelayMs: 5000 });
}
