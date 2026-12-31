import { NextResponse } from 'next/server';
import { getVodCatalog, publicVodItem, vodSourcePage } from '../../../../lib/vodCatalog';
import { allowLocal } from '../../../../lib/localLimits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  if (params.get('refresh') === '1' && !allowLocal('vod-catalog-refresh', 6, 60_000)) {
    return NextResponse.json({ error: 'Demasiadas actualizaciones. Inténtalo más tarde.' }, { status: 429 });
  }
  const offset = Number(params.get('offset') || 0);
  if (!Number.isSafeInteger(offset) || offset < 0) return NextResponse.json({ error: 'Paginación inválida.' }, { status: 400 });
  try {
    const catalog = await getVodCatalog(params.get('refresh') === '1');
    if (params.has('version') && params.get('version') !== catalog.version) {
      return NextResponse.json({ error: 'La lista cambió durante la carga. Actualízala de nuevo.' }, { status: 409 });
    }
    return NextResponse.json({
      enabled: true, source: vodSourcePage, total: catalog.items.length, version: catalog.version,
      warning: catalog.warning, updatedAt: catalog.updatedAt,
      items: catalog.items.slice(offset, offset + 500).map(publicVodItem),
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    console.error('No se pudo cargar la fuente VOD.');
    return NextResponse.json({ error: 'No se pudo cargar la fuente VOD.' }, { status: 503 });
  }
}
