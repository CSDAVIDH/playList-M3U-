import { NextResponse } from 'next/server';
import { allowLocal } from '../../../../lib/localLimits';
import { getVodCatalog } from '../../../../lib/vodCatalog';
import { lookupWikidata } from '../../../../lib/wikidata';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const cache = new Map<string, { expires: number; value: Awaited<ReturnType<typeof lookupWikidata>> }>();

export async function GET(request: Request) {
  if (!allowLocal('vod-metadata', 60, 60_000)) return NextResponse.json({ error: 'Demasiadas consultas de metadatos.' }, { status: 429 });
  const id = new URL(request.url).searchParams.get('id');
  if (!id || !/^[a-f0-9]{64}$/.test(id)) return NextResponse.json({ error: 'Referencia inválida.' }, { status: 400 });
  try {
    const item = (await getVodCatalog()).items.find(entry => entry.id === id);
    if (!item || (item.kind !== 'movie' && item.kind !== 'series' && item.kind !== 'episode')) {
      return NextResponse.json({ error: 'Ficha no encontrada.' }, { status: 404 });
    }
    const kind = item.kind === 'movie' ? 'movie' : 'series';
    const title = kind === 'series' ? item.seriesName || item.title : item.title;
    const key = `${kind}:${title.normalize('NFKC').toLocaleLowerCase('es')}`;
    const cached = cache.get(key);
    if (cached && cached.expires > Date.now()) {
      return NextResponse.json(cached.value, { headers: { 'Cache-Control': 'private, max-age=3600' } });
    }
    const value = await lookupWikidata(title, kind);
    if (cache.size >= 500) {
      const oldest = cache.keys().next().value;
      if (oldest) cache.delete(oldest);
    }
    cache.set(key, { value, expires: Date.now() + 6 * 60 * 60 * 1000 });
    return NextResponse.json(value, { headers: { 'Cache-Control': 'private, max-age=3600' } });
  } catch {
    console.error('No se pudieron consultar metadatos en Wikidata.');
    return NextResponse.json({ error: 'Metadatos no disponibles en este momento.' }, { status: 503 });
  }
}
