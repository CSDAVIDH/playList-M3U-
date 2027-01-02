import 'server-only';

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { resolve4 } from 'node:dns/promises';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';
import { readFinalCatalog } from './finalCatalog';

type Resource = { url: string; expires: number; playlist: boolean };
type Upstream = { response: IncomingMessage; url: URL };

const maxManifestBytes = 1024 * 1024;
const maxMediaBytes = 32 * 1024 * 1024;
const maxBufferedBytes = 8 * 1024 * 1024;
const maxConcurrent = 8;
const maxRequestsPerMinute = 240;
let activeRequests = 0;
let windowStart = 0;
let windowRequests = 0;

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(address, prefix, 'ipv4');

class ProxyError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function acquire(): () => void {
  const now = Date.now();
  if (now - windowStart >= 60000) { windowStart = now; windowRequests = 0; }
  if (activeRequests >= maxConcurrent || windowRequests >= maxRequestsPerMinute)
    throw new ProxyError(429, 'Límite local de solicitudes alcanzado.');
  activeRequests++;
  windowRequests++;
  let released = false;
  return () => {
    if (!released) { released = true; activeRequests--; }
  };
}

function secret(): Buffer {
  const value = process.env.M3UA_STREAM_PROXY_KEY || '';
  if (!/^[0-9a-f]{64}$/i.test(value)) throw new ProxyError(503, 'Conexión compatible no configurada.');
  return Buffer.from(value, 'hex');
}

function seal(resource: Resource, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(resource), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
}

function unseal(token: string, key: Buffer): Resource {
  if (!/^[A-Za-z0-9_-]{1,16384}$/.test(token)) throw new ProxyError(400, 'Recurso inválido.');
  try {
    const data = Buffer.from(token, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    const value: unknown = JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8'));
    if (!value || typeof value !== 'object') throw new Error();
    const resource = value as Partial<Resource>;
    if (typeof resource.url !== 'string' || typeof resource.expires !== 'number' ||
        typeof resource.playlist !== 'boolean' || resource.expires < Date.now()) throw new Error();
    return resource as Resource;
  } catch {
    throw new ProxyError(403, 'Recurso inválido o caducado.');
  }
}

function parseUrl(value: string): URL {
  if (value.length > 8192) throw new ProxyError(403, 'Destino no permitido.');
  let url: URL;
  try { url = new URL(value); } catch { throw new ProxyError(403, 'Destino no permitido.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw new ProxyError(403, 'Destino no permitido.');
  return url;
}

let access: { hosts: Set<string>; urls: Map<string, string> } | undefined;

function catalogAccess() {
  if (access) return access;
  const stations = readFinalCatalog().stations;
  const hosts = new Set<string>();
  const urls = new Map<string, string>();
  for (const station of stations) {
    try {
      const url = parseUrl(station.streamUrl);
      hosts.add(url.host);
      urls.set(station.id, url.href);
    } catch (error) {
      if (!(error instanceof ProxyError)) throw error;
      // Unsupported catalog URLs remain available through direct playback.
    }
  }
  access = { hosts, urls };
  return access;
}

async function connect(url: URL, hosts: Set<string>, ownHosts: Set<string>, method: string, range: string | null, signal: AbortSignal): Promise<IncomingMessage> {
  if (!hosts.has(url.host) || ownHosts.has(url.host) || ownHosts.has(url.hostname))
    throw new ProxyError(403, 'Dominio o puerto no autorizado.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) === 6) throw new ProxyError(403, 'Destino IPv6 no disponible.');
  let addresses: string[];
  try {
    addresses = isIP(host) === 4 ? [host] : await resolve4(host);
  } catch {
    throw new ProxyError(502, 'No se pudo resolver el origen.');
  }
  if (!addresses.length || addresses.some(address => isIP(address) !== 4 || blocked.check(address, 'ipv4')))
    throw new ProxyError(403, 'Destino de red no permitido.');
  if (signal.aborted) throw new ProxyError(504, 'Solicitud cancelada.');
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).request(url, {
      method, signal, agent: false, family: 4,
      headers: { 'accept-encoding': 'identity', ...(range ? { range } : {}) },
      lookup: (_hostname, _options, callback) => callback(null, addresses[0], 4),
    }, resolve);
    request.setTimeout(10000, () => request.destroy(new Error('timeout')));
    request.on('error', () => reject(new ProxyError(502, 'No se pudo conectar con el origen.')));
    request.end();
  });
}

async function fetchResource(value: string, hosts: Set<string>, ownHosts: Set<string>, method: string, range: string | null, signal: AbortSignal): Promise<Upstream> {
  let url = parseUrl(value);
  const visited = new Set<string>();
  for (let count = 0; count <= 4; count++) {
    if (visited.has(url.href)) throw new ProxyError(502, 'Bucle de redirección.');
    visited.add(url.href);
    const response = await connect(url, hosts, ownHosts, method, range, signal);
    if ([301, 302, 303, 307, 308].includes(response.statusCode || 0)) {
      const location = response.headers.location;
      response.destroy();
      if (!location || count === 4) throw new ProxyError(502, 'Redirección no válida.');
      try { url = parseUrl(new URL(location, url).href); }
      catch { throw new ProxyError(502, 'Redirección no válida.'); }
      continue;
    }
    return { response, url };
  }
  throw new ProxyError(502, 'Demasiadas redirecciones.');
}

async function readBounded(response: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const part of response) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    length += chunk.length;
    if (length > limit) {
      response.destroy();
      throw new ProxyError(413, 'Recurso demasiado grande.');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function rewritePlaylist(text: string, base: URL, hosts: Set<string>, key: Buffer): string {
  if (!text.trimStart().startsWith('#EXTM3U') || text.includes('{$'))
    throw new ProxyError(502, 'Manifiesto HLS no compatible.');
  let nextPlaylist = false;
  let resources = 0;
  const rewrite = (value: string, playlist: boolean) => {
    if (++resources > 2000) throw new ProxyError(413, 'Demasiados recursos en el manifiesto.');
    let url: URL;
    try { url = parseUrl(new URL(value, base).href); }
    catch { throw new ProxyError(502, 'Recurso HLS no compatible.'); }
    if (!hosts.has(url.host)) throw new ProxyError(403, 'Dominio o puerto HLS no autorizado.');
    const token = seal({ url: url.href, expires: Date.now() + 6 * 60 * 60 * 1000, playlist }, key);
    return `/api/stream?resource=${token}`;
  };
  const result = text.split(/\r?\n/).map(line => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith('#')) {
      if (trimmed.startsWith('#EXT-X-STREAM-INF:')) nextPlaylist = true;
      const playlist = /^#EXT-X-(MEDIA|I-FRAME-STREAM-INF|RENDITION-REPORT):/.test(trimmed);
      const rewritten = line.replace(/\bURI="([^"]*)"/g, (_match, uri: string) => `URI="${rewrite(uri, playlist)}"`);
      if (/\bURI=(?!")/i.test(rewritten)) throw new ProxyError(502, 'URI HLS no compatible.');
      return rewritten;
    }
    const playlist = nextPlaylist || /\.m3u8(?:$|[?#])/i.test(trimmed);
    nextPlaylist = false;
    return rewrite(trimmed, playlist);
  }).join('\n');
  if (Buffer.byteLength(result) > 2 * maxManifestBytes) throw new ProxyError(413, 'Manifiesto reescrito demasiado grande.');
  return result;
}

export async function proxyStream(request: Request): Promise<Response> {
  let release: (() => void) | undefined;
  let transferred = false;
  try {
    const key = secret();
    if (!['GET', 'HEAD'].includes(request.method)) throw new ProxyError(405, 'Método no permitido.');
    if (request.url.length > 20000) throw new ProxyError(414, 'Solicitud demasiado grande.');
    const requestLength = request.headers.get('content-length');
    if ((requestLength && requestLength !== '0') || request.headers.has('transfer-encoding'))
      throw new ProxyError(413, 'La solicitud no admite cuerpo.');
    release = acquire();
    const requestUrl = new URL(request.url);
    const params = requestUrl.searchParams;
    const id = params.get('id');
    const token = params.get('resource');
    if ((!!id === !!token) || [...params.keys()].some(name => !['id', 'resource', 'hls'].includes(name) || params.getAll(name).length !== 1) ||
        (params.has('hls') && params.get('hls') !== '1'))
      throw new ProxyError(400, 'Solicitud inválida.');
    const { hosts, urls } = catalogAccess();
    let resource: Resource;
    if (id) {
      const url = urls.get(id);
      if (!url) throw new ProxyError(404, 'Canal no encontrado.');
      resource = { url, expires: 0, playlist: params.get('hls') === '1' };
    } else {
      if (params.has('hls')) throw new ProxyError(400, 'Solicitud inválida.');
      resource = unseal(token!, key);
    }
    const range = request.headers.get('range');
    if (range && (range.length > 128 || !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)))
      throw new ProxyError(416, 'Rango no compatible.');
    const boundedRange = range?.match(/^bytes=(\d+)-(\d+)$/);
    if (boundedRange) {
      const start = BigInt(boundedRange[1]), end = BigInt(boundedRange[2]);
      if (end < start || end - start + BigInt(1) > BigInt(maxMediaBytes)) throw new ProxyError(416, 'Rango no compatible.');
    }
    const suffixRange = range?.match(/^bytes=-(\d+)$/);
    if (suffixRange && (BigInt(suffixRange[1]) === BigInt(0) || BigInt(suffixRange[1]) > BigInt(maxMediaBytes)))
      throw new ProxyError(416, 'Rango no compatible.');
    const ownHosts = new Set([requestUrl.host, requestUrl.hostname, process.env.VERCEL_URL, process.env.VERCEL_PROJECT_PRODUCTION_URL]
      .filter((value): value is string => !!value).map(value => value.toLowerCase()));
    const { response, url } = await fetchResource(resource.url, hosts, ownHosts, request.method, range, request.signal);
    const status = response.statusCode || 502;
    if (status === 416) {
      const headers = new Headers({ 'Cache-Control': 'no-store' });
      if (response.headers['content-range']) headers.set('content-range', response.headers['content-range']);
      response.destroy();
      return new Response(null, { status, headers });
    }
    if (![200, 206].includes(status)) {
      response.destroy();
      throw new ProxyError(status >= 400 && status < 600 ? status : 502, 'El origen no entregó el recurso.');
    }
    const contentType = response.headers['content-type'] || '';
    if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') {
      response.destroy();
      throw new ProxyError(502, 'Codificación del origen no compatible.');
    }
    const playlist = resource.playlist || /\.m3u8$/i.test(url.pathname) ||
      /(?:application|audio)\/(?:vnd\.apple\.mpegurl|x-mpegurl|mpegurl)/i.test(contentType);
    const lengthHeader = response.headers['content-length'];
    const length = lengthHeader && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : undefined;
    if (lengthHeader && (length === undefined || !Number.isSafeInteger(length))) {
      response.destroy();
      throw new ProxyError(502, 'Longitud del recurso no válida.');
    }
    let partialLength: bigint | undefined;
    if (status === 206) {
      const match = (response.headers['content-range'] || '').match(/^bytes (\d+)-(\d+)\/(\d+|\*)$/);
      if (!match) { response.destroy(); throw new ProxyError(502, 'Rango del origen no válido.'); }
      const start = BigInt(match[1]), end = BigInt(match[2]);
      partialLength = end - start + BigInt(1);
      if (end < start || (match[3] !== '*' && end >= BigInt(match[3])) ||
          (length !== undefined && partialLength !== BigInt(length)) ||
          (boundedRange && (start !== BigInt(boundedRange[1]) || end > BigInt(boundedRange[2])))) {
        response.destroy();
        throw new ProxyError(502, 'Rango del origen no válido.');
      }
      if (partialLength > BigInt(length === undefined ? maxBufferedBytes : maxMediaBytes)) {
        response.destroy();
        throw new ProxyError(413, 'Rango demasiado grande.');
      }
    }
    const headers = new Headers({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges'] as const) {
      const value = response.headers[name];
      if (value) headers.set(name, value);
    }
    if (!playlist && length !== undefined && length > maxMediaBytes) {
      response.destroy();
      throw new ProxyError(413, 'Recurso demasiado grande para la conexión compatible.');
    }
    if (!playlist && length === undefined && !token && !(boundedRange && status === 206)) {
      response.destroy();
      throw new ProxyError(422, 'Flujo continuo no compatible; utiliza la conexión directa.');
    }
    if (request.method === 'HEAD') {
      if (playlist) {
        headers.delete('content-length');
        headers.delete('accept-ranges');
        headers.set('content-type', 'application/vnd.apple.mpegurl');
      }
      response.destroy();
      return new Response(null, { status, headers });
    }
    if (playlist) {
      if (status !== 200 || range) { response.destroy(); throw new ProxyError(502, 'Manifiesto parcial no compatible.'); }
      if (length !== undefined && length > maxManifestBytes) { response.destroy(); throw new ProxyError(413, 'Manifiesto demasiado grande.'); }
      const body = rewritePlaylist((await readBounded(response, maxManifestBytes)).toString('utf8'), url, hosts, key);
      headers.delete('content-length');
      headers.delete('accept-ranges');
      headers.set('content-type', 'application/vnd.apple.mpegurl');
      return new Response(body, { status: 200, headers });
    }
    if (length === undefined) {
      const body = await readBounded(response, maxBufferedBytes);
      if (partialLength !== undefined && partialLength !== BigInt(body.length))
        throw new ProxyError(502, 'Longitud del rango no válida.');
      headers.set('content-length', String(body.length));
      const stream = Readable.from(body);
      stream.once('end', release);
      stream.once('close', release);
      stream.once('error', release);
      const result = new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { status, headers });
      transferred = true;
      return result;
    }
    const done = release;
    response.once('end', done);
    response.once('close', done);
    response.once('error', done);
    const result = new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, { status, headers });
    transferred = true;
    return result;
  } catch (error) {
    const status = error instanceof ProxyError ? error.status : 502;
    return new Response(error instanceof ProxyError ? error.message : 'Error al obtener el recurso.', {
      status, headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8', ...(status === 429 ? { 'Retry-After': '60' } : {}) },
    });
  } finally {
    if (!transferred) release?.();
  }
}
