import { NextResponse } from 'next/server';
import { getVodCatalog, vodAuthorized } from '../../../../lib/vodCatalog';
import { hasVodSession, openVodUrl, validateVodProxySecret } from '../../../../lib/vodProxy';
import { serveVodMedia } from '../../../../lib/vodMedia';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function GET(request: Request) {
  if (!vodAuthorized()) return NextResponse.json({ error: 'Fuente VOD no habilitada.' }, { status: 403 });
  if (!hasVodSession(request)) return NextResponse.json({ error: 'Inicia sesión para acceder a VOD.' }, { status: 401 });
  const params = new URL(request.url).searchParams;
  const id = params.get('id');
  const token = params.get('t');
  if ((!id && !token) || (id && token) || (id && !/^[a-f0-9]{64}$/.test(id))) {
    return NextResponse.json({ error: 'Referencia inválida.' }, { status: 400 });
  }
  try {
    validateVodProxySecret();
    let url: string;
    if (id) {
      const item = (await getVodCatalog()).items.find(entry => entry.id === id);
      if (!item) return NextResponse.json({ error: 'Contenido no encontrado.' }, { status: 404 });
      url = item.url;
    } else {
      url = openVodUrl(token!);
    }
    return await serveVodMedia(request, url);
  } catch {
    console.error('No se pudo servir el contenido multimedia VOD.');
    return NextResponse.json({ error: 'No se pudo reproducir el contenido. Comprueba la configuración o inténtalo más tarde.' }, { status: 502 });
  }
}
