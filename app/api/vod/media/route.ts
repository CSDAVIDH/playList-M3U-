import { NextResponse } from 'next/server';
import { getVodCatalog } from '../../../../lib/vodCatalog';
import { openVodUrl } from '../../../../lib/vodProxy';
import { referenceFingerprint, resolveVodReference, serveVodMedia, VodMediaError } from '../../../../lib/vodMedia';
import { isInformationalVod } from '../../../../lib/vodModel';
import { acquireLocal, allowLocal } from '../../../../lib/localLimits';
import { holdResponse } from '../../../../lib/holdResponse';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function GET(request: Request) {
  if (!allowLocal('vod-media', 600, 60_000)) return NextResponse.json({ error: 'Demasiadas solicitudes.' }, { status: 429 });
  const params = new URL(request.url).searchParams;
  const id = params.get('id');
  const token = params.get('t');
  const ref = params.get('ref');
  if ((!id && !token) || (id && token) || (id && !/^[a-f0-9]{64}$/.test(id)) ||
      (ref !== null && (!id || !/^\d{1,4}-[a-f0-9]{16}(?:\.\d{1,4}-[a-f0-9]{16}){0,3}$/.test(ref)))) {
    return NextResponse.json({ error: 'Referencia inválida.' }, { status: 400 });
  }
  const release = acquireLocal('vod-media', 12);
  if (!release) return NextResponse.json({ error: 'Demasiadas reproducciones simultáneas.' }, { status: 429 });
  let streaming = false;
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(25000)]);
    let url: string;
    const references = ref === null ? [] : ref.split('.').map(part => {
      const [index, fingerprint] = part.split('-');
      return { index: Number(index), fingerprint };
    });
    if (id) {
      const item = (await getVodCatalog()).items.find(entry => entry.id === id);
      if (!item) return NextResponse.json({ error: 'Contenido no encontrado.' }, { status: 404 });
      if (isInformationalVod(item)) return NextResponse.json({ error: 'Este catálogo es informativo y no ofrece reproducción.' }, { status: 410 });
      url = await resolveVodReference(item.url, references, undefined, signal);
    } else {
      url = openVodUrl(token!);
    }
    const response = await serveVodMedia(request, url, undefined, id ? (nextUrl, index) => {
      if (references.length >= 4) throw new Error('Demasiados manifiestos HLS anidados.');
      const next = [...references, { index, fingerprint: referenceFingerprint(nextUrl) }];
      return `/api/vod/media?id=${id}&ref=${next.map(part => `${part.index}-${part.fingerprint}`).join('.')}`;
    } : undefined, signal);
    const result = holdResponse(response, signal, release);
    streaming = true;
    return result;
  } catch (error) {
    const code = error instanceof VodMediaError ? error.code
      : error instanceof Error && error.name === 'AbortError' ? 'timeout'
        : error instanceof Error && 'code' in error && typeof error.code === 'string' && ['ENOTFOUND', 'EAI_AGAIN'].includes(error.code) ? 'dns' : 'upstream_error';
    console.error('No se pudo servir el contenido multimedia VOD:', code);
    const headers = new Headers({ 'X-M3UA-Error': code });
    if (error instanceof VodMediaError && error.retryAfter) headers.set('Retry-After', error.retryAfter);
    return NextResponse.json({ error: error instanceof VodMediaError ? error.message : 'No se pudo acceder al contenido multimedia.', code },
      { status: error instanceof VodMediaError ? error.status : 502, headers });
  } finally { if (!streaming) release(); }
}
