import { NextResponse } from 'next/server';
import { sourceUrl } from '../../../../lib/contentSources';
import { allowLocal } from '../../../../lib/localLimits';
import { readRequestBody } from '../../../../lib/readRequestBody';
import { sealVodUrl } from '../../../../lib/vodProxy';
import { allowedSourceRequest } from '../../../../lib/sourceRequest';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  if (!allowedSourceRequest(request)) {
    return NextResponse.json({ error: 'Solicitud no permitida.' }, { status: 403 });
  }
  if (!allowLocal('content-source-playback', 30, 60_000)) return NextResponse.json({ error: 'Demasiadas solicitudes. Inténtalo más tarde.' }, { status: 429 });
  try {
    const body: unknown = JSON.parse(await readRequestBody(request, 8192));
    if (!body || typeof body !== 'object' || !('url' in body) || typeof body.url !== 'string') {
      return NextResponse.json({ error: 'Dirección inválida.' }, { status: 400 });
    }
    const url = sourceUrl(body.url);
    const token = sealVodUrl(url);
    return NextResponse.json({ url: `/api/vod/media?t=${encodeURIComponent(token)}` }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('No se pudo preparar la reproducción de la fuente local.');
    return NextResponse.json({ error: error instanceof Error && error.message.startsWith('Configura VOD_PROXY_SECRET')
      ? 'El servidor no tiene configurada la reproducción de fuentes añadidas.' : 'No se pudo preparar esta reproducción.' }, { status: 400 });
  }
}
