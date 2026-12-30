import { getRemote, RemoteResponse } from './remote';
import { rewriteVodPlaylist } from './vodProxy';

const maxBytes = 3 * 1024 * 1024;
type RangeRequest = { header: string; start?: number; end?: number; suffix?: number };

function parseRange(value: string | null): RangeRequest | undefined {
  if (!value) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) throw new Error('Rango no admitido.');
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix < 1 || suffix > maxBytes) throw new Error('Rango no admitido.');
    return { header: `bytes=-${suffix}`, suffix };
  }
  const start = Number(match[1]);
  const requestedEnd = match[2] ? Number(match[2]) : start + maxBytes - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd) || requestedEnd < start || start > Number.MAX_SAFE_INTEGER - maxBytes) {
    throw new Error('Rango no admitido.');
  }
  const end = Math.min(requestedEnd, start + maxBytes - 1);
  return { header: `bytes=${start}-${end}`, start, end };
}

function contentRange(response: RemoteResponse): { start: number; end: number; total: number } {
  const header = response.headers?.['content-range'];
  const match = typeof header === 'string' ? /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(header) : null;
  if (!match) throw new Error('La fuente no proporcionó un rango válido.');
  const [start, end, total] = match.slice(1).map(Number);
  if (![start, end, total].every(Number.isSafeInteger) || start > end || end >= total || end - start + 1 !== response.body.length) {
    throw new Error('La fuente proporcionó un rango incompleto.');
  }
  return { start, end, total };
}

export async function serveVodMedia(
  request: Request,
  url: string,
  get: (target: string, signal: AbortSignal, limit: number, range?: string) => Promise<RemoteResponse> = getRemote,
): Promise<Response> {
  const requested = parseRange(request.headers.get('range'));
  const response = await get(url, AbortSignal.timeout(20000), maxBytes, requested?.header);
  if (response.status !== 200 && response.status !== 206) throw new Error('La fuente no está disponible.');
  if (response.truncated) throw new Error('La respuesta supera el límite permitido.');
  const range = response.status === 206 ? contentRange(response) : undefined;
  if (requested && response.status === 200 && (requested.suffix || requested.start !== 0)) throw new Error('La fuente no admite este rango.');
  if (requested?.start !== undefined && range && range.start !== requested.start) throw new Error('La fuente devolvió otro rango.');
  if (requested?.end !== undefined && range && range.end > requested.end) throw new Error('La fuente devolvió otro rango.');
  if (requested?.suffix && range && (range.end !== range.total - 1 || response.body.length > requested.suffix)) throw new Error('La fuente devolvió otro rango.');

  const textStart = response.body.toString('utf8', 0, 16).replace(/^\uFEFF/, '');
  if (textStart.startsWith('#EXTM3U')) {
    if (requested || response.body.length > 512 * 1024 || (range && range.total !== response.body.length)) throw new Error('Manifiesto HLS incompleto.');
    const manifest = rewriteVodPlaylist(response.body.toString('utf8'), response.url);
    return new Response(manifest, {
      headers: { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' },
    });
  }
  if (!requested && range && (range.start !== 0 || range.total !== response.body.length)) {
    throw new Error('El segmento supera el límite permitido.');
  }
  const type = response.headers?.['content-type']?.split(';')[0].trim().toLowerCase() || '';
  const path = new URL(url).pathname.toLowerCase();
  const fallbackType = /\.(mp4|m4v)$/.test(path) ? 'video/mp4' : path.endsWith('.webm') ? 'video/webm' : 'application/octet-stream';
  const safeType = /^(video\/(mp4|webm|mp2t|quicktime)|audio\/(aac|mpeg|mp4|ogg))$/.test(type) ? type : fallbackType;
  const headers = new Headers({
    'Content-Type': safeType, 'Content-Length': String(response.body.length),
    'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cross-Origin-Resource-Policy': 'same-origin',
  });
  if (requested && range) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${range.total}`);
  return new Response(new Uint8Array(response.body), { status: requested && range ? 206 : 200, headers });
}
