import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { getCatalog, mergeChannels } from '../lib/catalog';
import { parseM3U } from '../lib/parseM3U';
import { checkStream, inspectHls, runStreamCheck, RemoteResponse } from '../lib/checkStream';

test('interpreta atributos y comentarios intermedios sin perder el país de origen', () => {
  const parsed = parseM3U('#EXTM3U\n#EXTINF:-1 tvg-id="Canal.es@HD" group-title="News;Public",Canal, HD\n#EXTVLCOPT:test\nhttps://example.com/live.m3u8\n', 'ES');
  assert.equal(parsed[0].name, 'Canal, HD');
  assert.deepEqual(parsed[0].countries, ['ES']);
  assert.deepEqual(parsed[0].categories, ['News', 'Public']);
});

test('combina duplicados por URL o nombre normalizado y conserva metadatos', () => {
  const merged = mergeChannels([
    [{ name: 'Canál Uno', url: 'https://example.com/a', countries: ['ES'], categories: ['Noticias'] },
      { name: 'Otro', url: 'https://example.com/b', countries: ['BR'] }],
    [{ name: '  canal uno ', url: 'https://example.com/c', countries: ['BR'] },
      { name: 'Otro', url: 'https://example.com/a', categories: ['General'] }],
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].url, 'https://example.com/a');
  assert.deepEqual(merged[0].countries, ['ES', 'BR']);
  assert.deepEqual(merged[0].categories, ['Noticias', 'General']);
});

test('incluye RTP Bolivia como canal añadido y prioriza su URL frente a duplicados', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response([
      '#EXTM3U',
      '#EXTINF:-1,Otro canal',
      'https://example.test/other.m3u8',
      '#EXTINF:-1,RTP Bolivia',
      'https://example.test/other-rtp.m3u8',
    ].join('\n'));
    const catalog = await getCatalog(true, ['original', 'manual']);
    assert.equal(catalog.channels[0].name, 'Otro canal');
    const matches = catalog.channels.filter(channel => channel.name === 'RTP Bolivia');
    assert.equal(matches.length, 1);
    assert.equal(matches[0].url, 'https://rtp.noxun.net/hls720/stream3.m3u8');
    assert.deepEqual(matches[0].countries, ['BO']);
    assert.ok(matches[0].sourceIds.includes('original') && matches[0].sourceIds.includes('manual'));
    assert.equal((await getCatalog(false, [])).channels.length, 0);
    assert.equal((await getCatalog(false, ['original'])).channels.some(channel => channel.url === 'https://rtp.noxun.net/hls720/stream3.m3u8'), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('requiere manifiesto HLS y segmento multimedia, no solo HTTP 200', async () => {
  const segment = Buffer.alloc(400);
  segment[0] = segment[188] = 0x47;
  const responses: Record<string, RemoteResponse> = {
    'https://example.com/master': { status: 200, body: Buffer.from('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nmedia\n'), url: 'https://example.com/master' },
    'https://example.com/media': { status: 200, body: Buffer.from('#EXTM3U\n#EXTINF:4,\nsegment.ts\n'), url: 'https://example.com/media' },
    'https://example.com/segment.ts': { status: 200, body: segment, url: 'https://example.com/segment.ts' },
    'https://example.com/html': { status: 200, body: Buffer.from('<html>ok</html>'), url: 'https://example.com/html' },
    'https://example.com/gone': { status: 410, body: Buffer.alloc(0), url: 'https://example.com/gone' },
  };
  const get = async (url: string) => responses[url];
  const signal = new AbortController().signal;
  assert.equal((await inspectHls('https://example.com/master', signal, get)).status, 'active');
  await assert.rejects(inspectHls('https://example.com/html', signal, get));
  assert.equal((await inspectHls('https://example.com/gone', signal, get)).status, 'inactive');
  responses['https://example.com/gone'].url = 'https://other.example.com/expired';
  await assert.rejects(inspectHls('https://example.com/gone', signal, get));
  responses['https://example.com/segment.ts'].body = Buffer.from('not media');
  await assert.rejects(inspectHls('https://example.com/master', signal, get));
});

test('rechaza destinos privados y protocolos no permitidos sin marcarlos inactivos', async () => {
  for (const url of ['http://127.0.0.1/stream.m3u8', 'http://[::1]/stream.m3u8', 'file:///etc/passwd']) {
    assert.equal((await checkStream(url)).status, 'unknown');
  }
});

test('requiere dos confirmaciones para marcar un recurso retirado', async () => {
  let attempts = 0;
  const removed = { status: 'inactive' as const, detail: 'retirado' };
  assert.equal((await runStreamCheck(async () => { attempts++; return removed; })).status, 'inactive');
  assert.equal(attempts, 2);
  attempts = 0;
  assert.equal((await runStreamCheck(async () => {
    if (attempts++ === 0) return removed;
    throw new Error('timeout');
  })).status, 'unknown');
  attempts = 0;
  assert.equal((await runStreamCheck(async () => {
    if (attempts++ === 0) throw new Error('error temporal');
    return removed;
  })).status, 'unknown');
});
