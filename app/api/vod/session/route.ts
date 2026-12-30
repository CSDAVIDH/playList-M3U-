import { createHash, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { redisCommand } from '../../../../lib/redis';
import { vodAuthorized, vodSourcePage } from '../../../../lib/vodCatalog';
import { createVodSession, hasVodSession, validateVodProxySecret } from '../../../../lib/vodProxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const cookieName = 'm3ua_vod';
const rateScript = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], 60) end
if count > 20 then return 0 end
return 1
`;

function configured(): boolean {
  try {
    validateVodProxySecret();
    return (process.env.VOD_ACCESS_PASSWORD || '').length >= 24;
  } catch {
    return false;
  }
}

function sameOrigin(request: Request): boolean {
  try {
    const host = request.headers.get('host');
    const protocol = request.headers.get('x-forwarded-proto') || new URL(request.url).protocol.slice(0, -1);
    if (!host || !/^(http|https)$/.test(protocol)) return false;
    return new URL(request.headers.get('origin') || '').origin === new URL(`${protocol}://${host}`).origin;
  }
  catch { return false; }
}

export async function GET(request: Request) {
  const enabled = vodAuthorized();
  return NextResponse.json({
    enabled, source: vodSourcePage, configured: enabled && configured(),
    authenticated: enabled && configured() && hasVodSession(request),
  }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: Request) {
  if (!sameOrigin(request)) return NextResponse.json({ error: 'Origen no permitido.' }, { status: 403 });
  if (!vodAuthorized() || !configured()) return NextResponse.json({ error: 'Configura la autorización y las credenciales VOD en el servidor.' }, { status: 503 });
  if (Number(request.headers.get('content-length') || 0) > 1024 || !request.body) return NextResponse.json({ error: 'Solicitud inválida.' }, { status: 400 });
  let password: unknown;
  try {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1024) { await reader.cancel(); return NextResponse.json({ error: 'Solicitud demasiado grande.' }, { status: 413 }); }
      chunks.push(value);
    }
    const body: { password?: unknown } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    password = body?.password;
  } catch {
    return NextResponse.json({ error: 'Solicitud inválida.' }, { status: 400 });
  }
  if (typeof password !== 'string' || password.length > 512) return NextResponse.json({ error: 'Solicitud inválida.' }, { status: 400 });
  try {
    const allowed = await redisCommand<number>('EVAL', rateScript, 1, 'm3ua:vod:login-rate');
    if (allowed !== 1) return NextResponse.json({ error: 'Demasiados intentos. Espera un minuto.' }, { status: 429 });
    const expected = createHash('sha256').update(process.env.VOD_ACCESS_PASSWORD || '').digest();
    const actual = createHash('sha256').update(password).digest();
    if (!timingSafeEqual(expected, actual)) return NextResponse.json({ error: 'Credencial incorrecta.' }, { status: 401 });
    const response = NextResponse.json({ authenticated: true }, { headers: { 'Cache-Control': 'no-store' } });
    response.cookies.set(cookieName, createVodSession(), {
      httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', path: '/api/vod', maxAge: 8 * 60 * 60,
    });
    return response;
  } catch {
    console.error('No se pudo iniciar la sesión VOD.');
    return NextResponse.json({ error: 'No se pudo iniciar sesión. Revisa la configuración del servicio.' }, { status: 503 });
  }
}

export async function DELETE(request: Request) {
  if (!sameOrigin(request)) return NextResponse.json({ error: 'Origen no permitido.' }, { status: 403 });
  const response = NextResponse.json({ authenticated: false }, { headers: { 'Cache-Control': 'no-store' } });
  response.cookies.set(cookieName, '', { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', path: '/api/vod', maxAge: 0 });
  return response;
}
