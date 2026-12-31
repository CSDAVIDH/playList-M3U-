import 'server-only';

import { parseM3U } from '../../modules/catalog/parseM3U';
import { getRemote, RemoteResponse } from '../integrations/remote';
import { sourceRegistry } from '../../modules/tv/tvSources';

const freeCodecs = sourceRegistry.find(source => source.id === 'free-codecs');
const maxBytes = 512 * 1024;
export class SourceInspectionError extends Error {}

export async function inspectFreeCodecs(
  get: (target: string, signal: AbortSignal, limit: number) => Promise<RemoteResponse> =
    (target, signal, limit) => getRemote(target, signal, limit, undefined, 0, ['www.free-codecs.com']),
) {
  if (!freeCodecs?.url) throw new SourceInspectionError('No se ha configurado la fuente.');
  const response = await get(freeCodecs.url, AbortSignal.timeout(15000), maxBytes);
  if (response.status !== 200 && response.status !== 206) throw new SourceInspectionError(`La fuente respondió HTTP ${response.status}.`);
  if (response.truncated) throw new SourceInspectionError('La fuente supera el límite de análisis de 512 KiB.');
  if (response.status === 206) {
    const header = response.headers?.['content-range'];
    const range = typeof header === 'string' ? /^bytes 0-(\d+)\/(\d+)$/i.exec(header) : null;
    if (!range || Number(range[1]) + 1 !== Number(range[2]) || response.body.length !== Number(range[2])) {
      throw new SourceInspectionError('La fuente devolvió una lista parcial.');
    }
  }
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(response.body); }
  catch { throw new SourceInspectionError('La lista no contiene texto UTF-8 válido.'); }
  if (!text.trimStart().startsWith('#EXTM3U')) throw new SourceInspectionError('La fuente no contiene una lista M3U válida.');
  const entries = parseM3U(text, undefined, true);
  if (!entries.length) throw new SourceInspectionError('La lista no contiene entradas HTTP válidas.');
  return {
    checkedAt: new Date().toISOString(),
    total: entries.length,
    titled: entries.filter(entry => entry.name !== 'Sin nombre').length,
    withPoster: entries.filter(entry => entry.tvgLogo || entry.m3uMetadata?.attributes.poster || entry.m3uMetadata?.attributes.cover).length,
    duplicateUrls: entries.length - new Set(entries.map(entry => new URL(entry.url).href)).size,
  };
}
