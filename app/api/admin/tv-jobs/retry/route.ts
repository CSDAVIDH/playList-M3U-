import { NextResponse } from 'next/server';
import { latestTvJob, retryTvJob } from '../../../../../lib/tvJobs';
import { redisCommand } from '../../../../../lib/redis';
import { allowLocal } from '../../../../../lib/localLimits';
import { hasAdminSession, sameAdminOrigin } from '../../../../../lib/adminAuth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  if (!sameAdminOrigin(request)) return NextResponse.json({ error: 'Origen no permitido.' }, { status: 403 });
  let authenticated: boolean;
  try { authenticated = await hasAdminSession(request); }
  catch {
    console.error('No se pudo validar la sesión administrativa para reintentar trabajos.');
    return NextResponse.json({ error: 'No se pudo validar la sesión administrativa.' }, { status: 503 });
  }
  if (!authenticated) return NextResponse.json({ error: 'Se requiere una sesión administrativa válida.' }, { status: 401 });
  if (!allowLocal('tv-jobs-retry', 4, 60_000)) return NextResponse.json({ error: 'Demasiados reintentos.' }, { status: 429 });
  try {
    if (await redisCommand('SET', 'm3ua:tv-job:start-rate', '1', 'NX', 'EX', 15) !== 'OK') {
      return NextResponse.json({ error: 'Espera antes de reintentar.' }, { status: 429 });
    }
    const { job } = await latestTvJob(0);
    if (!job || job.status !== 'failed') return NextResponse.json({ error: 'No hay un trabajo fallido para reintentar.' }, { status: 409 });
    await retryTvJob(job.id);
    return NextResponse.json({ id: job.id }, { status: 202 });
  } catch {
    console.error('No se pudo reintentar el trabajo de TV.');
    return NextResponse.json({ error: 'No se pudo reintentar el trabajo.' }, { status: 503 });
  }
}
