import { NextResponse } from 'next/server';
import { getCatalog } from '../../../lib/catalog';
import { isTvSourceId, tvSources } from '../../../lib/tvSources';
import { allowLocal } from '../../../lib/localLimits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    if (params.get('refresh') === '1' && !allowLocal('tv-catalog-refresh', 6, 60_000)) {
      return NextResponse.json({ error: 'Demasiadas actualizaciones. Inténtalo más tarde.' }, { status: 429 });
    }
    const offset = Number(params.get('offset') || 0);
    if (!Number.isSafeInteger(offset) || offset < 0) return NextResponse.json({ error: 'Paginación inválida.' }, { status: 400 });
    const rawSources = params.get('sources');
    const selected = rawSources === null ? undefined : rawSources ? rawSources.split(',') : [];
    if (selected && (selected.length > tvSources.length || !selected.every(isTvSourceId))) {
      return NextResponse.json({ error: 'Fuentes inválidas.' }, { status: 400 });
    }
    const result = await getCatalog(params.get('refresh') === '1', selected);
    if (params.has('version') && params.get('version') !== result.version) {
      return NextResponse.json({ error: 'Las listas cambiaron durante la carga. Vuelve a actualizarlas.' }, { status: 409 });
    }
    return NextResponse.json({
      channels: result.channels.slice(offset, offset + 1000),
      total: result.channels.length,
      version: result.version,
      warnings: result.warnings,
      sourceStates: result.sourceStates,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('Error al cargar el catálogo:', error);
    return NextResponse.json({ error: 'No se pudo cargar el catálogo. Vuelve a intentarlo.' }, { status: 503 });
  }
}
