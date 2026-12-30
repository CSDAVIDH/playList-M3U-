import { inspectHls, runStreamCheck } from './checkStream';
import { getRemote, RemoteResponse } from './remote';
import type { Availability } from './availability';

export function looksLikeMp4(body: Buffer): boolean {
  if (body.length < 16 || body.toString('ascii', 4, 8) !== 'ftyp') return false;
  const size = body.readUInt32BE(0);
  return size >= 16 && size <= body.length && /^[\x20-\x7e]{4}$/.test(body.toString('ascii', 8, 12));
}

export async function inspectVod(
  url: string,
  signal: AbortSignal,
  get: (target: string, signal: AbortSignal, limit: number) => Promise<RemoteResponse> = getRemote,
): Promise<Omit<Availability, 'checkedAt'>> {
  const response = await get(url, signal, 64 * 1024);
  if (response.status === 410 && response.url === new URL(url).href) {
    return { status: 'inactive', detail: 'El servidor indica que el archivo fue retirado (HTTP 410).' };
  }
  if (response.status !== 200 && response.status !== 206) throw new Error('No se pudo acceder al archivo.');
  if (looksLikeMp4(response.body)) return { status: 'active', detail: 'Cabecera MP4 y acceso parcial verificados desde el servidor.' };
  if (response.body.toString('utf8', 0, 16).replace(/^\uFEFF/, '').startsWith('#EXTM3U')) {
    return inspectHls(url, signal, get);
  }
  throw new Error('Formato o contenido multimedia sin confirmar.');
}

export async function checkVodStream(url: string): Promise<Availability> {
  const result = await runStreamCheck(signal => inspectVod(url, signal));
  if (result.status === 'unknown') result.detail = 'No se pudo confirmar el archivo; puede ser un error temporal, formato no compatible o enlace caducado.';
  return result;
}
