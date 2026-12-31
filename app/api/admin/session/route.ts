import { NextResponse } from 'next/server';
import { adminConfigured, adminCookieName, adminSessionMaxAge, createAdminSession, hasAdminSession, revokeAdminSession, sameAdminOrigin } from '../../../../lib/adminAuth';
import { redisCommand } from '../../../../lib/redis';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const configured = adminConfigured();
  try {
    const authenticated = configured && await hasAdminSession(request);
    return NextResponse.json({ configured, authenticated }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    console.error('No se pudo validar la sesión administrativa.');
    return NextResponse.json({ error: 'No se pudo validar la sesión.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
}

export async function POST(request: Request) {
  if (!sameAdminOrigin(request)) return NextResponse.json({ error: 'Origen no permitido.' }, { status: 403 });
  if (!adminConfigured()) return NextResponse.json({ error: 'Configura la autenticación administrativa en el servidor.' }, { status: 503 });
  if (Number(request.headers.get('content-length') || 0) > 1024 || !request.body) return NextResponse.json({ error: 'Solicitud inválida.' }, { status: 400 });
  let credentials: { code?: unknown };
  try {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 1024) { await reader.cancel(); return NextResponse.json({ error: 'Solicitud demasiado grande.' }, { status: 413 }); }
      chunks.push(value);
    }
    credentials = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return NextResponse.json({ error: 'Solicitud inválida.' }, { status: 400 });
  }
  if (!credentials || typeof credentials.code !== 'string' || credentials.code.length > 128) {
    return NextResponse.json({ error: 'Solicitud inválida.' }, { status: 400 });
  }
  try {
    const allowed = await redisCommand<number>('EVAL', `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], 60) end
if count > 20 then return 0 end
return 1
`, 1, 'm3ua:admin:login-rate');
    if (!allowed) return NextResponse.json({ error: 'Demasiados intentos. Acceso bloqueado temporalmente; espera un minuto.' }, { status: 429, headers: { 'Retry-After': '60', 'Cache-Control': 'no-store' } });
    const token = await createAdminSession(credentials.code);
    if (!token) return NextResponse.json({ error: 'Código de acceso incorrecto.' }, { status: 401, headers: { 'Cache-Control': 'no-store' } });
    const response = NextResponse.json({ authenticated: true }, { headers: { 'Cache-Control': 'no-store' } });
    response.cookies.set(adminCookieName, token, {
      httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', path: '/api', maxAge: adminSessionMaxAge,
    });
    return response;
  } catch {
    console.error('No se pudo iniciar la sesión administrativa.');
    return NextResponse.json({ error: 'No se pudo iniciar sesión. Revisa la configuración del servidor.' }, { status: 503 });
  }
}

export async function DELETE(request: Request) {
  if (!sameAdminOrigin(request)) return NextResponse.json({ error: 'Origen no permitido.' }, { status: 403 });
  try {
    await revokeAdminSession(request);
    const response = NextResponse.json({ authenticated: false }, { headers: { 'Cache-Control': 'no-store' } });
    response.cookies.set(adminCookieName, '', {
      httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', path: '/api', maxAge: 0,
    });
    return response;
  } catch {
    console.error('No se pudo cerrar la sesión administrativa.');
    return NextResponse.json({ error: 'No se pudo cerrar sesión. Inténtalo de nuevo.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
}
