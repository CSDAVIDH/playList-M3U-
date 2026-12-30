import { Availability } from './availability';
import { getRemote, RemoteResponse } from './remote';
export type { RemoteResponse } from './remote';

function looksLikeMedia(data: Buffer): boolean {
  if (data.length >= 376 && data[0] === 0x47 && data[188] === 0x47) return true;
  if (data.length >= 12 && ['ftyp', 'styp', 'moof', 'moov'].includes(data.toString('ascii', 4, 8))) return true;
  if (data.length >= 3 && data.toString('ascii', 0, 3) === 'ID3') return true;
  return data.length >= 2 && data[0] === 0xff && (data[1] & 0xf6) === 0xf0;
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
    if (response.status < 200 || response.status >= 300) throw new Error(`HTTP ${response.status}`);
    const lines = response.body.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/).map(line => line.trim());
    if (lines[0] !== '#EXTM3U') throw new Error('No se pudo validar una lista HLS');
    const masterIndex = lines.findIndex(line => line.startsWith('#EXT-X-STREAM-INF:'));
    if (masterIndex >= 0) {
      const variant = lines.slice(masterIndex + 1).find(line => line && !line.startsWith('#'));
      if (!variant) throw new Error('Lista HLS principal sin variante');
      manifestUrl = new URL(variant, response.url).href;
      continue;
    }
    if (lines.some(line => line.startsWith('#EXT-X-KEY:') && !/METHOD=NONE(?:,|$)/i.test(line))) {
      throw new Error('No se puede verificar un segmento cifrado');
    }
    const segmentIndex = lines.findIndex(line => line.startsWith('#EXTINF:'));
    const segment = segmentIndex >= 0 ? lines.slice(segmentIndex + 1).find(line => line && !line.startsWith('#')) : undefined;
    if (!segment) throw new Error('Lista HLS sin segmentos disponibles');
    const media = await get(new URL(segment, response.url).href, signal, 4096);
    if ((media.status !== 200 && media.status !== 206) || !looksLikeMedia(media.body)) {
      throw new Error('No se pudo validar el segmento');
    }
    return { status: 'active', detail: 'Lista HLS y segmento multimedia verificados desde el servidor.' };
  }
  throw new Error('Demasiadas listas HLS anidadas');
}

export async function runStreamCheck(inspect: (signal: AbortSignal) => Promise<Omit<Availability, 'checkedAt'>>): Promise<Availability> {
  const configured = Number(process.env.STREAM_CHECK_TIMEOUT_MS || 8000);
  const timeout = Number.isFinite(configured) ? Math.min(12000, Math.max(2000, configured)) : 8000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let detail = 'No se pudo determinar la disponibilidad.';
  let inactiveCount = 0;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result = await inspect(controller.signal);
        if (result.status === 'inactive' && ++inactiveCount < 2) {
          detail = 'El origen indicó contenido retirado, pero falta confirmarlo.';
          continue;
        }
        return { ...result, checkedAt: new Date().toISOString() };
      } catch (error) {
        detail = controller.signal.aborted ? 'Tiempo de espera agotado.' : error instanceof Error ? error.message : detail;
        if (controller.signal.aborted) break;
      }
    }
    return { status: 'unknown', detail, checkedAt: new Date().toISOString() };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkStream(url: string): Promise<Availability> {
  return runStreamCheck(signal => inspectHls(url, signal));
}
