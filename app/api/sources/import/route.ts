import { NextResponse } from 'next/server';
import { sourceUrl } from '../../../../lib/contentSources';
import { acquireLocal, allowLocal } from '../../../../lib/localLimits';
import { readRequestBody } from '../../../../lib/readRequestBody';
import { getRemote } from '../../../../lib/remote';
import { allowedSourceRequest } from '../../../../lib/sourceRequest';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function POST(request: Request) {
  if (!allowedSourceRequest(request)) {
    return NextResponse.json({ error: 'Solicitud no permitida.' }, { status: 403 });
  }
  if (!allowLocal('content-source-import', 6, 60_000)) return NextResponse.json({ error: 'Demasiadas actualizaciones. Inténtalo más tarde.' }, { status: 429 });
  const release = acquireLocal('content-source-import', 2);
  if (!release) return NextResponse.json({ error: 'Hay otras fuentes actualizándose. Inténtalo más tarde.' }, { status: 429 });
  try {
    const body: unknown = JSON.parse(await readRequestBody(request, 8192));
    if (!body || typeof body !== 'object' || !('url' in body) || typeof body.url !== 'string') {
      return NextResponse.json({ error: 'Indica una dirección válida.' }, { status: 400 });
    }
    let url: string;
    try { url = sourceUrl(body.url); }
    catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : 'Dirección inválida.' }, { status: 400 }); }
    const response = await getRemote(url, AbortSignal.any([request.signal, AbortSignal.timeout(15000)]), 1024 * 1024);
    if (response.status !== 200 && response.status !== 206) return NextResponse.json({ error: `No se pudo descargar la fuente (HTTP ${response.status}).` }, { status: 502 });
    if (response.truncated || (response.status === 206 && response.headers?.['content-range'] !== `bytes 0-${response.body.length - 1}/${response.body.length}`)) {
      return NextResponse.json({ error: 'La lista está incompleta o supera 1 MiB.' }, { status: 422 });
    }
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(response.body); }
    catch { return NextResponse.json({ error: 'El archivo no contiene texto UTF-8 válido.' }, { status: 422 }); }
    return NextResponse.json({ text }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'No se pudo conectar con la fuente. Comprueba la dirección y vuelve a intentarlo.' }, { status: 502 });
  } finally { release(); }
}
