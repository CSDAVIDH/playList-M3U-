import { NextResponse } from 'next/server';
import { failTvJob, publishBatch, readTvJob, validJobMessage, verifyQstash } from '../../../../../lib/tvJobs';
import { readRequestBody } from '../../../../../lib/readRequestBody';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  let body: string;
  try { body = await readRequestBody(request, 65536); }
  catch { return new NextResponse(null, { status: 413 }); }
  try { await verifyQstash(request, body, '/api/worker/tv-check/failure'); }
  catch { return new NextResponse(null, { status: 401 }); }
  let message: unknown;
  try {
    const callback: { sourceBody?: unknown } = JSON.parse(body);
    if (typeof callback.sourceBody !== 'string' || callback.sourceBody.length > 4096) throw new Error('Inválido');
    message = JSON.parse(Buffer.from(callback.sourceBody, 'base64').toString('utf8'));
  } catch { return new NextResponse(null, { status: 400 }); }
  if (!validJobMessage(message)) return new NextResponse(null, { status: 400 });
  try {
    const job = await readTvJob(message.id);
    if (job && job.generation === message.generation && (job.status === 'pending' || job.status === 'processing')) {
      if (job.processed > message.offset) await publishBatch(message.id, job.processed, job.generation);
      else await failTvJob(message.id, message.offset, message.generation);
    }
    return new NextResponse(null, { status: 204 });
  } catch {
    console.error('No se pudo registrar el fallo de un trabajo de TV.');
    return new NextResponse(null, { status: 503 });
  }
}
