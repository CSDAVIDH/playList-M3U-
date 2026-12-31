import 'server-only';

import { createHash } from 'node:crypto';
import { getRemote, RemoteResponse } from './remote';
import { tvSources, TvSourceId } from '../../modules/tv/tvSources';

export async function fetchPlaylist(url: string, expectedSha256?: string): Promise<string> {
  const response = await fetch(url, {
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
    ...(expectedSha256 ? { headers: { 'Accept-Encoding': 'identity' } } : {}),
  });
  if (!response.ok || !response.body || (expectedSha256 && response.status !== 200)) throw new Error(`HTTP ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: !!expectedSha256 });
  const hash = expectedSha256 ? createHash('sha256') : undefined;
  let content = '';
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8 * 1024 * 1024) throw new Error('Lista demasiado grande');
      hash?.update(value);
      content += decoder.decode(value, { stream: true });
    }
    content += decoder.decode();
  } finally {
    await reader.cancel();
  }
  if (hash && hash.digest('hex') !== expectedSha256) throw new Error('La lista está incompleta o no coincide con la revisión configurada.');
  if (!content.trimStart().startsWith('#EXTM3U')) throw new Error('Lista M3U inválida');
  return content;
}

export async function fetchRaiserPlaylist(
  url: string,
  expectedSha256: string,
  get: (target: string, signal: AbortSignal, limit: number) => Promise<RemoteResponse> =
    (target, signal, limit) => getRemote(target, signal, limit, undefined, 0, ['gist.githubusercontent.com']),
): Promise<string> {
  const response = await get(url, AbortSignal.timeout(15000), 512 * 1024);
  if ((response.status !== 200 && response.status !== 206) || response.truncated) throw new Error('No se pudo descargar la lista completa de RaiserYT.');
  if (createHash('sha256').update(response.body).digest('hex') !== expectedSha256) throw new Error('La revisión de RaiserYT está incompleta o ha cambiado.');
  let content: string;
  try { content = new TextDecoder('utf-8', { fatal: true }).decode(response.body); }
  catch { throw new Error('La lista de RaiserYT no contiene UTF-8 válido.'); }
  if (!content.trimStart().startsWith('#PLAYLISTV')) throw new Error('Formato de RaiserYT inválido.');
  return content;
}

export async function fetchRegisteredTvPlaylist(
  id: TvSourceId,
  get: (target: string, signal: AbortSignal, limit: number, hosts: readonly string[]) => Promise<RemoteResponse> =
    (target, signal, limit, hosts) => getRemote(target, signal, limit, undefined, 0, hosts),
): Promise<string> {
  const source = tvSources.find(item => item.id === id);
  if (!source?.url) throw new Error('Fuente no disponible para descarga.');
  const hostname = new URL(source.url).hostname;
  const hosts = hostname === 'www.m3u.cl' ? [hostname, 'm3u.cl'] : [hostname];
  const response = await get(source.url, AbortSignal.timeout(15000), 8 * 1024 * 1024, hosts);
  if (response.status !== 200 && response.status !== 206) throw new Error(`HTTP ${response.status}`);
  if (response.truncated) throw new Error('Lista demasiado grande o incompleta.');
  if (response.status === 206 && response.headers?.['content-range'] !== `bytes 0-${response.body.length - 1}/${response.body.length}`) {
    throw new Error('Lista parcial.');
  }
  const content = response.body.toString('utf8');
  if (!content.trimStart().startsWith('#EXTM3U')) throw new Error('Lista M3U inválida.');
  return content;
}
