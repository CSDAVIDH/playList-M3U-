import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { isIP } from 'node:net';
import { PassThrough } from 'node:stream';
import { readFinalCatalog } from '../src/backend/services/finalCatalog';
import { proxyStream, rewritePlaylist } from '../src/backend/services/streamProxy';

const key = '42'.repeat(32);
const station = readFinalCatalog().stations.find(item => item.streamUrl.startsWith('http:') && new URL(item.streamUrl).hostname === 'hz1.teleport.cc')!;

test('reescribe manifiestos y protege recursos derivados de modificaciones y dominios ajenos', async () => {
  const host = new URL(station.streamUrl);
  const manifest = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nchild.m3u8\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\nsegment.ts\n';
  const result = rewritePlaylist(manifest, host, new Set([host.host]), Buffer.from(key, 'hex'));
  const tokens = [...result.matchAll(/\/api\/stream\?resource=([A-Za-z0-9_-]+)/g)].map(match => match[1]);
  assert.equal(tokens.length, 3);
  assert.ok(!result.includes('key.bin'));
  assert.throws(() => rewritePlaylist('#EXTM3U\nhttp://other.test/x.ts', host, new Set([host.host]), Buffer.from(key, 'hex')), /autorizado/);
  assert.throws(() => rewritePlaylist('#EXTM3U\n#EXT-X-KEY:URI=http://evil.test', host, new Set([host.host]), Buffer.from(key, 'hex')), /compatible/);
  assert.throws(() => rewritePlaylist(`#EXTM3U\n${'part.ts\n'.repeat(2001)}`, host, new Set([host.host]), Buffer.from(key, 'hex')), /Demasiados/);
  const old = process.env.M3UA_STREAM_PROXY_KEY;
  process.env.M3UA_STREAM_PROXY_KEY = key;
  try {
    const token = tokens[0];
    const changed = (token[0] === 'A' ? 'B' : 'A') + token.slice(1);
    const response = await proxyStream(new Request(`http://localhost/api/stream?resource=${changed}`));
    assert.equal(response.status, 403);
  } finally {
    if (old === undefined) delete process.env.M3UA_STREAM_PROXY_KEY;
    else process.env.M3UA_STREAM_PROXY_KEY = old;
  }
});

test('mantiene un recurso finito durante más de 55 segundos', { skip: process.env.M3UA_TEST_LONG !== '1', timeout: 70000 }, async () => {
  const old = process.env.M3UA_STREAM_PROXY_KEY;
  const originalHttp = http.request;
  process.env.M3UA_STREAM_PROXY_KEY = key;
  const numericStation = readFinalCatalog().stations.find(item => item.name === '90 FM' && item.list === 'radio')!;
  Reflect.set(http, 'request', (...args: unknown[]) => {
    const callback = args[2] as (response: PassThrough) => void;
    const req = new EventEmitter() as EventEmitter & { setTimeout: () => void; end: () => void };
    req.setTimeout = () => {};
    req.end = () => {
      const response = Object.assign(new PassThrough(), {
        statusCode: 200, headers: { 'content-type': 'audio/mpeg', 'content-length': '57' },
      });
      callback(response);
      response.write('a');
      let chunks = 0;
      const timer = setInterval(() => {
        if (++chunks === 56) response.end('a');
        else response.write('a');
      }, 1000);
      response.once('close', () => clearInterval(timer));
    };
    return req;
  });
  try {
    const start = Date.now();
    const response = await proxyStream(new Request(`http://localhost/api/stream?id=${numericStation.id}`));
    assert.equal(response.status, 200);
    assert.equal((await response.text()).length, 57);
    assert.ok(Date.now() - start >= 55000);
  } finally {
    Reflect.set(http, 'request', originalHttp);
    if (old === undefined) delete process.env.M3UA_STREAM_PROXY_KEY;
    else process.env.M3UA_STREAM_PROXY_KEY = old;
  }
});

test('valida DNS y redirecciones, y transmite rangos y manifiestos anidados', async () => {
  const old = process.env.M3UA_STREAM_PROXY_KEY;
  process.env.M3UA_STREAM_PROXY_KEY = key;
  let address = '93.184.216.34';
  let status = 200;
  let body = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nchild.m3u8\n';
  let headers: Record<string, string> = { 'content-type': 'application/vnd.apple.mpegurl' };
  let calls = 0;
  let hold = false;
  const opened: PassThrough[] = [];
  let receivedRange: string | undefined;
  const originalResolve = dns.resolve4;
  const originalHttp = http.request;
  const originalHttps = https.request;
  Reflect.set(dns, 'resolve4', async () => [address]);
  const fake = ((...args: unknown[]) => {
    calls++;
    const options = args[1] as { family: number; headers: Record<string, string>; lookup: (hostname: string, options: object, callback: (error: null, ip: string, family: number) => void) => void };
    assert.equal(options.family, 4);
    options.lookup('example.test', {}, (_error, ip, family) => {
      const host = (args[0] as URL).hostname;
      assert.equal(ip, isIP(host) ? host : address);
      assert.equal(family, 4);
    });
    const callback = args[2] as (response: PassThrough) => void;
    receivedRange = options.headers.range;
    const req = new EventEmitter() as EventEmitter & { setTimeout: () => void; end: () => void };
    req.setTimeout = () => {};
    req.end = () => {
      const response = Object.assign(new PassThrough(), { statusCode: status, headers });
      opened.push(response);
      callback(response);
      if (!hold) response.end(body);
    };
    return req;
  });
  Reflect.set(http, 'request', fake);
  Reflect.set(https, 'request', fake);
  try {
    const base = `http://localhost/api/stream?id=${station.id}&hls=1`;
    const first = await proxyStream(new Request(base));
    assert.equal(first.status, 200);
    const text = await first.text();
    const nested = text.match(/\/api\/stream\?resource=[A-Za-z0-9_-]+/)?.[0];
    assert.ok(nested);
    body = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:5,\nseg.ts\n';
    const second = await proxyStream(new Request(`http://localhost${nested}`));
    assert.equal(second.status, 200);
    const resources = [...(await second.text()).matchAll(/\/api\/stream\?resource=[A-Za-z0-9_-]+/g)].map(match => match[0]);
    const [keyUrl, segment] = resources;
    assert.ok(keyUrl);
    assert.ok(segment);
    headers = { 'content-type': 'application/octet-stream' }; body = 'key-data';
    const keyResponse = await proxyStream(new Request(`http://localhost${keyUrl}`));
    assert.equal(await keyResponse.text(), 'key-data');
    status = 206; body = 'abc';
    headers = { 'content-type': 'video/mp2t', 'content-length': '3', 'content-range': 'bytes 2-4/10', 'accept-ranges': 'bytes' };
    const partial = await proxyStream(new Request(`http://localhost${segment}`, { headers: { range: 'bytes=2-4' } }));
    assert.equal(partial.status, 206);
    assert.equal(receivedRange, 'bytes=2-4');
    assert.equal(partial.headers.get('content-range'), 'bytes 2-4/10');
    assert.equal(await partial.text(), 'abc');
    const head = await proxyStream(new Request(`http://localhost${segment}`, { method: 'HEAD' }));
    assert.equal(head.status, 206);
    assert.equal(head.headers.get('content-length'), '3');
    status = 416; headers = { 'content-range': 'bytes */10' };
    const invalidRange = await proxyStream(new Request(`http://localhost${segment}`, { headers: { range: 'bytes=20-' } }));
    assert.equal(invalidRange.status, 416);
    assert.equal(invalidRange.headers.get('content-range'), 'bytes */10');
    assert.equal((await proxyStream(new Request(`http://localhost${segment}`, { headers: { range: 'bytes=0-1,3-4' } }))).status, 416);
    status = 206; headers = { 'content-range': 'bytes 2-4/10', 'content-length': '4' };
    assert.equal((await proxyStream(new Request(`http://localhost${segment}`, { headers: { range: 'bytes=2-4' } }))).status, 502);
    status = 200; headers = { 'content-type': 'audio/mpeg' };
    const radio = readFinalCatalog().stations.find(item => item.name === '90 FM' && item.list === 'radio')!;
    const radioUrl = `http://localhost/api/stream?id=${radio.id}`;
    assert.equal((await proxyStream(new Request(radioUrl))).status, 422);
    assert.equal((await proxyStream(new Request(radioUrl, { headers: { range: 'bytes=0-127' } }))).status, 422);
    headers = { 'content-type': 'video/mp2t', 'content-length': String(32 * 1024 * 1024 + 1) };
    assert.equal((await proxyStream(new Request(`http://localhost${segment}`))).status, 413);
    headers = { 'content-type': 'video/mp2t' }; body = 'a'.repeat(8 * 1024 * 1024 + 1);
    assert.equal((await proxyStream(new Request(`http://localhost${segment}`))).status, 413);
    headers = { 'content-type': 'video/mp2t' }; body = 'chunked';
    const buffered = await proxyStream(new Request(`http://localhost${segment}`));
    assert.equal(await buffered.text(), 'chunked');
    const secure = readFinalCatalog().stations.find(item => item.name === '+ Activa' && item.list === 'radio')!;
    headers = { 'content-type': 'audio/mpeg', 'content-length': '4' }; body = 'test';
    const secureResponse = await proxyStream(new Request(`http://localhost/api/stream?id=${secure.id}`));
    assert.equal(await secureResponse.text(), 'test');
    status = 302; headers = { location: station.streamUrl };
    const beforeLoop = calls;
    assert.equal((await proxyStream(new Request(base))).status, 502);
    assert.equal(calls, beforeLoop + 1);
    address = '127.0.0.1';
    const before = calls;
    assert.equal((await proxyStream(new Request(base))).status, 403);
    assert.equal(calls, before);
    address = '93.184.216.34';
    status = 302; headers = { location: 'http://example.invalid/path' };
    assert.equal((await proxyStream(new Request(base))).status, 403);
    assert.equal(calls, before + 1);
    assert.equal((await proxyStream(new Request('http://localhost/api/stream?id=not-a-channel'))).status, 404);
    assert.equal((await proxyStream(new Request(`${base}&id=other`))).status, 400);
    assert.equal((await proxyStream(new Request(base, { headers: { 'content-length': '1' } }))).status, 413);
    assert.equal((await proxyStream(new Request(`http://${new URL(station.streamUrl).host}/api/stream?id=${station.id}`))).status, 403);

    status = 200; headers = { 'content-type': 'video/mp2t', 'content-length': '4' }; hold = true;
    const streams = await Promise.all(Array.from({ length: 8 }, () => proxyStream(new Request(`http://localhost${segment}`))));
    assert.ok(streams.every(stream => stream.status === 200));
    assert.equal((await proxyStream(new Request(`http://localhost${segment}`))).status, 429);
    await streams[0].body!.cancel();
    await new Promise(resolve => setImmediate(resolve));
    const reopened = await proxyStream(new Request(`http://localhost${segment}`));
    assert.equal(reopened.status, 200);
    await Promise.all([...streams.slice(1), reopened].map(stream => stream.body!.cancel()));
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(opened.slice(-9).every(stream => stream.destroyed));
    hold = false;
    let accepted = 0;
    let limited: Response | undefined;
    for (let i = 0; i < 250; i++) {
      const response = await proxyStream(new Request(`http://localhost${segment}`, { method: 'HEAD' }));
      if (response.status === 429) { limited = response; break; }
      assert.equal(response.status, 200);
      accepted++;
    }
    assert.ok(accepted > 0 && accepted <= 240);
    assert.equal(limited?.status, 429);
    assert.equal(limited?.headers.get('retry-after'), '60');
  } finally {
    Reflect.set(dns, 'resolve4', originalResolve);
    Reflect.set(http, 'request', originalHttp);
    Reflect.set(https, 'request', originalHttps);
    if (old === undefined) delete process.env.M3UA_STREAM_PROXY_KEY;
    else process.env.M3UA_STREAM_PROXY_KEY = old;
  }
});

test('sin clave configurada la intermediación falla explícitamente', async () => {
  const old = process.env.M3UA_STREAM_PROXY_KEY;
  delete process.env.M3UA_STREAM_PROXY_KEY;
  try {
    assert.equal((await proxyStream(new Request(`http://localhost/api/stream?id=${station.id}`))).status, 503);
  } finally {
    if (old !== undefined) process.env.M3UA_STREAM_PROXY_KEY = old;
  }
});
