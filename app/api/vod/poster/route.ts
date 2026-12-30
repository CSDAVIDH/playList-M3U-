import { NextResponse } from 'next/server';
import { getVodCatalog, vodAuthorized } from '../../../../lib/vodCatalog';
import { getRemote } from '../../../../lib/remote';
import { hasVodSession } from '../../../../lib/vodProxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  if (!vodAuthorized()) return new Response(null, { status: 403 });
  if (!hasVodSession(request)) return new Response(null, { status: 401 });
  const id = new URL(request.url).searchParams.get('id');
  if (!id || !/^[a-f0-9]{64}$/.test(id)) return new Response(null, { status: 400 });
  try {
    const item = (await getVodCatalog()).items.find(entry => entry.id === id);
    if (!item?.poster) return new Response(null, { status: 404 });
    const image = await getRemote(item.poster, AbortSignal.timeout(8000), 1024 * 1024);
    const type = image.headers?.['content-type']?.split(';')[0].trim().toLowerCase() || '';
    const completeRange = image.status === 206 && image.headers?.['content-range'] === `bytes 0-${image.body.length - 1}/${image.body.length}`;
    if ((image.status !== 200 && !completeRange) || image.truncated || !/^image\/(png|jpeg|gif|webp|avif)$/.test(type)) {
      return new Response(null, { status: 502 });
    }
    return new Response(new Uint8Array(image.body), {
      headers: { 'Content-Type': type, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cross-Origin-Resource-Policy': 'same-origin' },
    });
  } catch {
    console.error('No se pudo cargar una portada VOD.');
    return NextResponse.json({ error: 'Portada no disponible.' }, { status: 502 });
  }
}
