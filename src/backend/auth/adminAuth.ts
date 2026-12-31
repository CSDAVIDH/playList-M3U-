import 'server-only';

import { randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { redisCommand } from '../integrations/redis';

const cookieName = 'm3ua_admin';
export const adminSessionMaxAge = 8 * 60 * 60;

function config() {
  const hash = process.env.ADMIN_ACCESS_CODE_HASH || '';
  const secret = process.env.ADMIN_SESSION_SECRET || '';
  const match = /^scrypt\$32768\$8\$3\$([a-f0-9]{32})\$([a-f0-9]{64})$/.exec(hash);
  if (!match || secret.length < 32) {
    throw new Error('Configura las credenciales administrativas en el servidor.');
  }
  return { salt: Buffer.from(match[1], 'hex'), codeHash: Buffer.from(match[2], 'hex'), key: new TextEncoder().encode(secret) };
}

function publicUrl(): URL | null {
  try {
    const url = new URL(process.env.APP_PUBLIC_URL || '');
    const localHttp = process.env.NODE_ENV !== 'production' && url.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !localHttp) || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash) return null;
    return url;
  } catch {
    return null;
  }
}

function redisConfigured(): boolean {
  try {
    const url = new URL(process.env.UPSTASH_REDIS_REST_URL || '');
    return url.protocol === 'https:' && !!process.env.UPSTASH_REDIS_REST_TOKEN;
  } catch {
    return false;
  }
}

function sessionKey(id: string): string {
  return `m3ua:admin:session:${id}`;
}

function tokenFor(request: Request): string | null {
  const cookie = request.headers.get('cookie')?.split(';').map(value => value.trim())
    .find(value => value.startsWith(`${cookieName}=`));
  const token = cookie?.slice(cookieName.length + 1);
  return token && token.length <= 1024 ? token : null;
}

async function verifiedSessionId(request: Request): Promise<string | null> {
  if (!adminConfigured()) return null;
  const token = tokenFor(request);
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, config().key, { algorithms: ['HS256'], issuer: 'm3ua', audience: 'm3ua-admin' });
    return typeof payload.jti === 'string' && /^[0-9a-f-]{36}$/i.test(payload.jti) ? payload.jti : null;
  } catch {
    return null;
  }
}

export function adminConfigured(): boolean {
  try {
    config();
    return publicUrl() !== null && redisConfigured();
  } catch {
    return false;
  }
}

export async function createAdminSession(code: string): Promise<string | null> {
  const settings = config();
  if (!/^[a-zA-Z0-9]{8,128}$/.test(code)) return null;
  const actual = await new Promise<Buffer>((resolve, reject) => {
    scrypt(code, settings.salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
      (error, derived) => error ? reject(error) : resolve(derived));
  });
  if (!timingSafeEqual(settings.codeHash, actual)) return null;

  const id = randomUUID();
  const token = await new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('m3ua')
    .setAudience('m3ua-admin')
    .setJti(id)
    .setIssuedAt()
    .setExpirationTime(`${adminSessionMaxAge}s`)
    .sign(settings.key);
  const stored = await redisCommand<string>('SET', sessionKey(id), '1', 'EX', adminSessionMaxAge);
  if (stored !== 'OK') throw new Error('No se pudo guardar la sesión administrativa.');
  return token;
}

export async function hasAdminSession(request: Request): Promise<boolean> {
  const id = await verifiedSessionId(request);
  if (!id) return false;
  return await redisCommand<string | null>('GET', sessionKey(id)) === '1';
}

export async function revokeAdminSession(request: Request): Promise<void> {
  const id = await verifiedSessionId(request);
  if (id) await redisCommand('DEL', sessionKey(id));
}

export function sameAdminOrigin(request: Request): boolean {
  try {
    const expected = publicUrl();
    return !!expected && new URL(request.headers.get('origin') || '').origin === expected.origin;
  } catch {
    return false;
  }
}

export { cookieName as adminCookieName };
