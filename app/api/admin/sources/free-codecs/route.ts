import { NextResponse } from 'next/server';
import { inspectFreeCodecs, SourceInspectionError } from '../../../../../lib/sourceInspection';
import { acquireLocal, allowLocal } from '../../../../../lib/localLimits';
import { hasAdminSession, sameAdminOrigin } from '../../../../../lib/adminAuth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function POST(request: Request) {
  if (!sameAdminOrigin(request)) return NextResponse.json({ error: 'Origen no permitido.' }, { status: 403 });
  let authenticated: boolean;
  try { authenticated = await hasAdminSession(request); }
  catch {
    console.error('No se pudo validar la sesión administrativa para analizar fuentes.');
    return NextResponse.json({ error: 'No se pudo validar la sesión administrativa.' }, { status: 503 });
  }
  if (!authenticated) return NextResponse.json({ error: 'Se requiere una sesión administrativa válida.' }, { status: 401 });
  if (!allowLocal('source-inspection', 6, 60_000)) return NextResponse.json({ error: 'Demasiadas solicitudes.' }, { status: 429 });
  const release = acquireLocal('source-inspection', 1);
  if (!release) return NextResponse.json({ error: 'La fuente ya se está analizando.' }, { status: 429 });
  try {
    return NextResponse.json(await inspectFreeCodecs(), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('No se pudo analizar Free-Codecs.');
    return NextResponse.json({ error: error instanceof SourceInspectionError ? error.message : 'No se pudo conectar con la fuente.' }, { status: 502 });
  } finally { release(); }
}
