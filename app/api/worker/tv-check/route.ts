import { NextResponse } from 'next/server';
import { runTvBatch, validJobMessage, verifyQstash } from '../../../../lib/tvJobs';
import { readRequestBody } from '../../../../lib/readRequestBody';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function POST(request: Request) {
  let body: string;
  try { body = await readRequestBody(request, 2048); }
  catch { return new NextResponse(null, { status: 413 }); }
  try { await verifyQstash(request, body, '/api/worker/tv-check'); }
  catch { return new NextResponse(null, { status: 401 }); }
  let message: unknown;
  try { message = JSON.parse(body); } catch { return new NextResponse(null, { status: 400 }); }
  if (!validJobMessage(message)) return new NextResponse(null, { status: 400 });
  try {
    await runTvBatch(message.id, message.offset, message.generation);
    return new NextResponse(null, { status: 204 });
  } catch {
    console.error('No se pudo procesar un lote de TV; QStash puede reintentarlo.');
    return new NextResponse(null, { status: 503 });
  }
}
