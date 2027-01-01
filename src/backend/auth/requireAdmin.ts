import 'server-only';

import { NextResponse } from 'next/server';
import { hasAdminSession } from './adminAuth';

export async function requireAdmin(
  request: Request,
  authenticate: (request: Request) => Promise<boolean> = hasAdminSession,
): Promise<NextResponse | null> {
  try {
    if (await authenticate(request)) return null;
    return NextResponse.json({ error: 'Se requiere una sesión administrativa válida.' },
      { status: 401, headers: { 'Cache-Control': 'no-store' } });
  } catch {
    console.error('No se pudo validar la sesión administrativa.');
    return NextResponse.json({ error: 'No se pudo validar la sesión administrativa.' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
}
