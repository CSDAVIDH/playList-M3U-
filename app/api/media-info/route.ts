import { NextResponse } from 'next/server';
import { getCatalog } from '../../../lib/catalog';
import { getVodCatalog } from '../../../lib/vodCatalog';
import { getRemote } from '../../../lib/remote';
import { samplePlaybackType } from '../../../lib/playbackFormat';
import { acquireLocal, allowLocal } from '../../../lib/localLimits';
import { isTvSourceId, tvSources } from '../../../lib/tvSources';
import { isInformationalVod } from '../../../lib/vodModel';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function GET(request: Request) {
  if (!allowLocal('media-info', 120, 60_000)) return NextResponse.json({ error: 'Demasiadas consultas de formato.', code: 'rate_limit' }, { status: 429 });
  const params = new URL(request.url).searchParams;
  const id = params.get('id');
  const kind = params.get('kind');
  const sources = params.get('sources')?.split(',').filter(Boolean);
  if (!id || !/^[a-f0-9]{64}$/.test(id) || (kind !== 'tv' && kind !== 'vod') ||
      (kind === 'vod' && sources) || (sources && (sources.length > tvSources.length || !sources.every(isTvSourceId)))) {
    return NextResponse.json({ error: 'Referencia inválida.', code: 'invalid_reference' }, { status: 400 });
  }
  const release = acquireLocal('media-info', 3, `${kind}:${id}`);
  if (!release) return NextResponse.json({ error: 'Consulta de formato ocupada.', code: 'busy' }, { status: 429 });
  try {
    const url = kind === 'tv'
      ? (await getCatalog(false, sources?.filter(isTvSourceId))).channels.flatMap(channel => channel.alternatives).find(item => item.id === id)?.url
      : (await getVodCatalog()).items.find(item => item.id === id && !isInformationalVod(item))?.url;
    if (!url) return NextResponse.json({ error: 'Contenido no encontrado.', code: 'not_found' }, { status: 404 });
    const response = await getRemote(url, AbortSignal.timeout(8000), 4096, undefined, 0, undefined, undefined, { connectTimeoutMs: 5000, honorRetryAfter: true });
    if (response.status !== 200 && response.status !== 206) {
      const retry = response.headers?.['retry-after'];
      return NextResponse.json({ error: 'No se pudo consultar el formato del origen.', code: 'upstream_http', upstreamStatus: response.status },
        { status: response.status === 429 || response.status === 503 ? response.status : 502, headers: typeof retry === 'string' && retry.length <= 128 ? { 'Retry-After': retry } : undefined });
    }
    if (response.status === 206 && !/^bytes 0-\d+\/(?:\d+|\*)$/i.test(String(response.headers?.['content-range'] || ''))) {
      return NextResponse.json({ error: 'El origen devolvió un rango inicial inválido.', code: 'invalid_range' }, { status: 502 });
    }
    const rawMime = response.headers?.['content-type']?.split(';')[0].trim().toLowerCase();
    const mime = rawMime && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(rawMime) ? rawMime : undefined;
    return NextResponse.json({ type: samplePlaybackType(response.body, mime), mime, upstreamStatus: response.status }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    const code = error instanceof Error && error.name === 'AbortError' ? 'timeout'
      : error instanceof Error && 'code' in error && typeof error.code === 'string' && ['ENOTFOUND', 'EAI_AGAIN'].includes(error.code) ? 'dns'
        : 'connection';
    console.error('Consulta de formato fallida:', code);
    return NextResponse.json({ error: 'No se pudo consultar el formato; puedes elegirlo manualmente.', code }, { status: 502 });
  } finally { release(); }
}
