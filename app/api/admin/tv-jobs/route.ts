import { NextResponse } from 'next/server';
import { getCatalog } from '../../../../lib/catalog';
import { isTvSourceId, tvSources, TvSourceId } from '../../../../lib/tvSources';
import { jobConfig, latestTvJob, persistentJobsConfigured, startTvJob } from '../../../../lib/tvJobs';
import { redisCommand } from '../../../../lib/redis';
import { allowLocal } from '../../../../lib/localLimits';
import { hasAdminSession, sameAdminOrigin } from '../../../../lib/adminAuth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function GET(request: Request) {
  let authenticated: boolean;
  try { authenticated = await hasAdminSession(request); }
  catch {
    console.error('No se pudo validar la sesión administrativa para consultar trabajos.');
    return NextResponse.json({ error: 'No se pudo validar la sesión administrativa.' }, { status: 503 });
  }
  if (!authenticated) return NextResponse.json({ error: 'Se requiere una sesión administrativa válida.' }, { status: 401 });
  if (!allowLocal('tv-jobs-read', 600, 60_000)) return NextResponse.json({ error: 'Demasiadas consultas.' }, { status: 429 });
  if (!persistentJobsConfigured()) return NextResponse.json({ mode: 'local', job: null, results: [] }, { headers: { 'Cache-Control': 'no-store' } });
  const offset = Number(new URL(request.url).searchParams.get('offset') || 0);
  if (!Number.isSafeInteger(offset) || offset < 0) return NextResponse.json({ error: 'Paginación inválida.' }, { status: 400 });
  try {
    jobConfig();
    return NextResponse.json({ mode: 'persistent', ...await latestTvJob(offset) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('No se pudo consultar el trabajo de TV.');
    return NextResponse.json({ error: error instanceof Error && error.message.startsWith('Falta configurar ') ? error.message : 'No se pudo consultar el trabajo.' }, { status: 503 });
  }
}

export async function POST(request: Request) {
  if (!sameAdminOrigin(request)) return NextResponse.json({ error: 'Origen no permitido.' }, { status: 403 });
  let authenticated: boolean;
  try { authenticated = await hasAdminSession(request); }
  catch {
    console.error('No se pudo validar la sesión administrativa para iniciar trabajos.');
    return NextResponse.json({ error: 'No se pudo validar la sesión administrativa.' }, { status: 503 });
  }
  if (!authenticated) return NextResponse.json({ error: 'Se requiere una sesión administrativa válida.' }, { status: 401 });
  if (!allowLocal('tv-jobs-start', 4, 60_000)) return NextResponse.json({ error: 'Demasiados trabajos. Inténtalo más tarde.' }, { status: 429 });
  if (!persistentJobsConfigured()) return NextResponse.json({ error: 'La cola persistente no está configurada.', mode: 'local' }, { status: 503 });
  if (!request.body || Number(request.headers.get('content-length') || 0) > 1024 * 1024) return NextResponse.json({ error: 'Solicitud inválida.' }, { status: 400 });
  let value: { sources?: unknown; ids?: unknown };
  try {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 1024 * 1024) { await reader.cancel(); return NextResponse.json({ error: 'Solicitud demasiado grande.' }, { status: 413 }); }
      chunks.push(value);
    }
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch { return NextResponse.json({ error: 'Solicitud inválida.' }, { status: 400 }); }
  if (!value || !Array.isArray(value.sources) || value.sources.length > tvSources.length ||
    !value.sources.every((id: unknown) => typeof id === 'string' && isTvSourceId(id)) ||
    new Set(value.sources).size !== value.sources.length ||
    (value.ids !== undefined && (!Array.isArray(value.ids) || !value.ids.length || value.ids.length > 2000 ||
      !value.ids.every((id: unknown) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)) ||
      new Set(value.ids).size !== value.ids.length))) {
    return NextResponse.json({ error: 'Fuentes o canales inválidos.' }, { status: 400 });
  }
  try {
    jobConfig();
    if (await redisCommand('SET', 'm3ua:tv-job:start-rate', '1', 'NX', 'EX', 15) !== 'OK') {
      return NextResponse.json({ error: 'Espera antes de iniciar otro trabajo.' }, { status: 429, headers: { 'Retry-After': '15' } });
    }
    const catalog = await getCatalog(false, value.sources as TvSourceId[]);
    const ids = value.ids === undefined ? undefined : new Set(value.ids as string[]);
    const channels = ids ? catalog.channels.filter(channel => ids.has(channel.id)) : catalog.channels;
    if (!channels.length || (ids && channels.length !== ids.size)) return NextResponse.json({ error: 'La selección no corresponde al catálogo actual.' }, { status: 400 });
    const id = await startTvJob(channels.map(channel => ({ id: channel.id, url: channel.url })));
    return NextResponse.json({ id }, { status: 202, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof Error && error.message === 'Ya hay una comprobación en curso.') return NextResponse.json({ error: error.message }, { status: 409 });
    console.error('No se pudo iniciar el trabajo de TV.');
    return NextResponse.json({ error: error instanceof Error && error.message.startsWith('Falta configurar ') ? error.message : 'No se pudo iniciar el trabajo.' }, { status: 503 });
  }
}
