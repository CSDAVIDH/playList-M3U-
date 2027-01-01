import 'server-only';

import { NextResponse } from 'next/server';
import { createHash } from 'node:crypto';
import { isTvSourceId, tvSources } from '../../modules/tv/tvSources';
import { allowLocal } from '../services/localLimits';
import { readRecoveredEntries, recoveredPublicStations } from '../services/recoveredCatalog';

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
    const sourceFilter = selected === undefined || selected.length === tvSources.length ? undefined :
      [...selected, ...(selected.includes('original') ? ['backup-original', 'backup-added'] : [])];
    const publicChannels = recoveredPublicStations(readRecoveredEntries(), sourceFilter);
    const version = createHash('sha256').update(JSON.stringify(publicChannels)).digest('hex');
    if (params.has('version') && params.get('version') !== version) {
      return NextResponse.json({ error: 'Las listas cambiaron durante la carga. Vuelve a actualizarlas.' }, { status: 409 });
    }
    return NextResponse.json(publicChannels.slice(offset), { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    console.error('Error al cargar el catálogo.');
    return NextResponse.json({ error: 'No se pudo cargar el catálogo. Vuelve a intentarlo.' }, { status: 503 });
  }
}
