import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';

const blockedV4 = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as [string, number][]) blockedV4.addSubnet(address, prefix, 'ipv4');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const blockedV6 = new BlockList();
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as [string, number][]) {
  blockedV6.addSubnet(address, prefix, 'ipv6');
}

function isPublic(address: string, family: number): boolean {
  return family === 4 ? !blockedV4.check(address, 'ipv4')
    : family === 6 && globalV6.check(address, 'ipv6') && !blockedV6.check(address, 'ipv6');
}

export type RemoteResponse = {
  status: number;
  body: Buffer;
  location?: string;
  url: string;
  headers?: IncomingHttpHeaders;
  truncated?: boolean;
};

export async function getRemote(target: string, signal: AbortSignal, limit: number, range?: string, redirects = 0): Promise<RemoteResponse> {
  if (redirects > 4) throw new Error('Demasiadas redirecciones');
  const url = new URL(target);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      (url.port && url.port !== '80' && url.port !== '443')) throw new Error('URL no permitida');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const literalFamily = isIP(hostname);
  const addresses = literalFamily ? [{ address: hostname, family: literalFamily }] : await new Promise<LookupAddress[]>((resolve, reject) => {
    const abort = () => reject(new Error('Tiempo agotado'));
    if (signal.aborted) { abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    lookup(hostname, { all: true }).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
  if (signal.aborted) throw new Error('Tiempo agotado');
  if (!addresses.length || addresses.some(item => !isPublic(item.address, item.family))) throw new Error('Dirección no pública');
  const selected = addresses[0];
  const result = await new Promise<RemoteResponse>((resolve, reject) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
      signal,
      family: selected.family,
      lookup: (_host, _options, callback) => callback(null, selected.address, selected.family),
      headers: { 'User-Agent': 'M3UA/1.0', Range: range || `bytes=0-${limit - 1}`, Accept: '*/*' },
    }, response => {
      const status = response.statusCode || 0;
      if (status >= 300 && status < 400) {
        response.destroy();
        resolve({ status, body: Buffer.alloc(0), location: response.headers.location, url: url.href });
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      let finished = false;
      const finish = (truncated = false) => {
        if (finished) return;
        finished = true;
        resolve({ status, body: Buffer.concat(chunks, size), headers: response.headers, truncated, url: url.href });
      };
      response.on('data', (chunk: Buffer) => {
        const remaining = limit - size;
        chunks.push(chunk.subarray(0, remaining));
        size += Math.min(chunk.length, remaining);
        if (size >= limit) {
          const declared = Number(response.headers['content-length']);
          finish(chunk.length > remaining || !Number.isFinite(declared) || declared > limit);
          response.destroy();
        }
      });
      response.on('end', () => finish());
      response.on('error', error => { if (!finished) reject(error); });
      response.on('aborted', () => { if (!finished) reject(new Error('Respuesta interrumpida')); });
    });
    request.on('error', reject);
    request.end();
  });
  if (result.status >= 300 && result.status < 400 && result.location) {
    return getRemote(new URL(result.location, url).href, signal, limit, range, redirects + 1);
  }
  return result;
}
