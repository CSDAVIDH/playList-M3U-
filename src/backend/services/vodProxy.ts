import 'server-only';

import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const aad = Buffer.from('M3UA-VOD-v1');
const lifetimeMs = 6 * 60 * 60 * 1000;

function proxyKey(): Buffer {
  const value = process.env.VOD_PROXY_SECRET || '';
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) throw new Error('Configura VOD_PROXY_SECRET con una clave aleatoria de 32 bytes en base64.');
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32) throw new Error('La clave VOD_PROXY_SECRET no es válida.');
  return key;
}

export function validateVodProxySecret(): void {
  proxyKey();
}

export function createVodSession(): string {
  const payload = `v1.${Date.now() + 8 * 60 * 60 * 1000}.${randomBytes(16).toString('base64url')}`;
  const mac = createHmac('sha256', proxyKey()).update(`M3UA-VOD-SESSION:${payload}`).digest('base64url');
  return `${payload}.${mac}`;
}

export function hasVodSession(request: Request): boolean {
  const cookie = request.headers.get('cookie')?.split(';').map(value => value.trim()).find(value => value.startsWith('m3ua_vod='));
  const token = cookie?.slice('m3ua_vod='.length);
  if (!token || token.length > 200) return false;
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1' || !/^\d{13}$/.test(parts[1]) || !/^[A-Za-z0-9_-]{22}$/.test(parts[2]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[3])) return false;
  const expires = Number(parts[1]);
  if (expires <= Date.now() || expires > Date.now() + 8 * 60 * 60 * 1000) return false;
  try {
    const expected = createHmac('sha256', proxyKey()).update(`M3UA-VOD-SESSION:${parts.slice(0, 3).join('.')}`).digest();
    const actual = Buffer.from(parts[3], 'base64url');
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function permittedUrl(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
    (url.port && url.port !== '80' && url.port !== '443') || url.href.length > 3000) {
    throw new Error('URL multimedia no permitida.');
  }
  return url.href;
}

export function sealVodUrl(url: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', proxyKey(), iv);
  cipher.setAAD(aad);
  const plain = JSON.stringify({ url: permittedUrl(url), expires: Date.now() + lifetimeMs });
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
}

export function openVodUrl(token: string): string {
  if (!/^[A-Za-z0-9_-]{1,8192}$/.test(token)) throw new Error('Referencia multimedia inválida.');
  try {
    const bytes = Buffer.from(token, 'base64url');
    if (bytes.length <= 28) throw new Error('Referencia inválida');
    const decipher = createDecipheriv('aes-256-gcm', proxyKey(), bytes.subarray(0, 12));
    decipher.setAAD(aad);
    decipher.setAuthTag(bytes.subarray(12, 28));
    const plain = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
    const data: { url?: unknown; expires?: unknown } = JSON.parse(plain);
    if (typeof data.url !== 'string' || typeof data.expires !== 'number' || data.expires < Date.now()) throw new Error('Referencia caducada');
    return permittedUrl(data.url);
  } catch {
    throw new Error('Referencia multimedia inválida o caducada.');
  }
}

export function rewriteVodPlaylist(text: string, baseUrl: string, makeReference?: (url: string, index: number) => string): string {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.replace(/^\uFEFF/, '').trim() !== '#EXTM3U') throw new Error('Manifiesto HLS inválido.');
  let count = 0;
  const reference = (value: string) => {
    if (++count > 10000) throw new Error('Manifiesto HLS demasiado grande.');
    const url = new URL(value, baseUrl).href;
    return makeReference ? makeReference(url, count - 1) : `/api/vod/media?t=${encodeURIComponent(sealVodUrl(url))}`;
  };
  const output = lines.map(line => {
    const trimmed = line.trim();
    if (!trimmed) return '';
    if (!trimmed.startsWith('#')) return reference(trimmed);
    if (!trimmed.startsWith('#EXT')) return '';
    if (trimmed.startsWith('#EXT-X-DEFINE:')) throw new Error('Las variables HLS no son compatibles.');
    if (trimmed.startsWith('#EXT-X-SESSION-DATA:') || trimmed.startsWith('#EXT-X-DATERANGE:')) return '';
    if (trimmed.startsWith('#EXTINF:')) {
      const duration = /^#EXTINF:(\d+(?:\.\d+)?),/.exec(trimmed);
      if (!duration) throw new Error('Manifiesto HLS inválido.');
      return `#EXTINF:${duration[1]},`;
    }
    const rewritten = line.replace(/\bURI="([^"]+)"/g, (_match, value: string) => `URI="${reference(value)}"`);
    if (/https?:\/\/|(?:token|pass(?:word)?|auth(?:orization)?|signature|secret|api[_-]?key|jwt)=/i.test(rewritten)) {
      throw new Error('El manifiesto contiene referencias no compatibles.');
    }
    return rewritten;
  }).join('\n');
  if (Buffer.byteLength(output) > 2 * 1024 * 1024) throw new Error('Manifiesto HLS demasiado grande.');
  return output;
}
