import { strict as assert } from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { inspectVod } from '../lib/checkVod';
import { createVodCatalogLoader, parseVodPlaylist, publicVodItem } from '../lib/vodCatalog';
import { groupVodItems, groupVodSeasons } from '../lib/vodModel';
import { createVodSession, hasVodSession, openVodUrl, rewriteVodPlaylist, sealVodUrl } from '../lib/vodProxy';
import { serveVodMedia } from '../lib/vodMedia';
import { fetchPlaylist } from '../lib/playlist';
import { emptyLibrary, readLibrary, toggleFavorite, updateWatchProgress } from '../lib/vodLibrary';
import type { RemoteResponse } from '../lib/remote';

test('analiza VOD, preserva metadatos y separa canales y duplicados', () => {
  const items = parseVodPlaylist([
    '#EXTM3U',
    '#EXTINF:-1 tvg-name="Película de prueba" tvg-logo="https://example.test/cover.jpg?token=fake" group-title="Filmes" pltv-subgroup="Ação",Otro nombre',
    'https://example.test/video.mp4?token=fake',
    '#EXTINF:-1 group-title="Filmes" pltv-subgroup="Ação",Duplicado',
    'https://example.test/video.mp4?token=fake',
    '#EXTINF:-1 group-title="Canais",Canal de prueba',
    'https://example.test/live.m3u8',
    '#EXTINF:-1 group-title="Filmes" pltv-subgroup="Desconocido",Sin género',
    'https://example.test/other.mp4',
    '#EXTINF:-1 group-title="Filmes" pltv-subgroup="Comédia Romântica",Géneros explícitos',
    'https://example.test/comedy.mp4',
  ].join('\n'));
  assert.equal(items.length, 3);
  assert.equal(items[0].title, 'Película de prueba');
  assert.equal(items[0].kind, 'movie');
  assert.equal(items[0].category, 'Acción');
  assert.equal(items[1].category, 'Desconocido');
  assert.deepEqual(items[2].categories, ['Comedia', 'Romance']);
  assert.equal(items[0].m3uMetadata?.length, 2);
  assert.equal(items[0].m3uMetadata?.[0].displayName, 'Otro nombre');
  assert.equal(items[0].m3uMetadata?.[0].attributes['tvg-name'], 'Película de prueba');
  const publicItem = JSON.stringify(publicVodItem(items[0]));
  assert.ok(!publicItem.includes('example.test') && !publicItem.includes('token=') && !publicItem.includes('m3uMetadata'));
});

test('exige la revisión completa de la lista y rechaza respuestas parciales o alteradas', async () => {
  const content = '#EXTM3U\n#EXTINF:-1,Prueba\nhttps://example.test/movie.mp4';
  const digest = createHash('sha256').update(content).digest('hex');
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(content, { status: 200 });
    assert.equal(await fetchPlaylist('https://example.test/playlist', digest), content);
    globalThis.fetch = async () => new Response(content.slice(0, -4), { status: 200 });
    await assert.rejects(fetchPlaylist('https://example.test/playlist', digest), /incompleta/);
    globalThis.fetch = async () => new Response(content, { status: 206 });
    await assert.rejects(fetchPlaylist('https://example.test/playlist', digest), /HTTP 206/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('conserva el catálogo y avisa si falla una actualización', async () => {
  const items = parseVodPlaylist('#EXTM3U\n#EXTINF:-1 group-title="Filmes" pltv-subgroup="Musical",Película\nhttps://example.test/movie.mp4');
  let fails = false;
  const load = createVodCatalogLoader(async () => {
    if (fails) throw new Error('fallo de descarga');
    return items;
  });
  const first = await load();
  assert.equal(first.items[0].category, 'Musical');
  fails = true;
  const originalError = console.error;
  try {
    console.error = () => {};
    const previous = await load(true);
    assert.equal(previous.version, first.version);
    assert.deepEqual(previous.items, first.items);
    assert.match(previous.warning || '', /no se pudo actualizar/i);
    fails = false;
    const updated = await load(true);
    assert.equal(updated.warning, undefined);
  } finally {
    console.error = originalError;
  }
});

test('agrupa únicamente series con el mismo identificador original y temporadas explícitas', () => {
  const items = parseVodPlaylist([
    '#EXTM3U',
    '#EXTINF:-1 group-title="Seriado" pltv-subgroup="Serie A",Serie A T1|EP02',
    'https://example.test/a2.mp4',
    '#EXTINF:-1 group-title="Seriado" pltv-subgroup="Serie A",Serie A T1|EP01',
    'https://example.test/a1.mp4',
    '#EXTINF:-1 group-title="Seriado" pltv-subgroup="Serie Á",Serie Á T1|EP01',
    'https://example.test/b1.mp4',
    '#EXTINF:-1 group-title="Seriado" pltv-subgroup="Serie A",Serie A sin numeración',
    'https://example.test/a-unknown.mp4',
  ].join('\n'));
  const groups = groupVodItems(items);
  assert.equal(groups.length, 2);
  const group = groups.find(item => item.title === 'Serie A');
  assert.ok(group);
  const seasons = groupVodSeasons(group);
  assert.equal(seasons[0].season, 1);
  assert.deepEqual(seasons[0].items.map(item => item.episode), [1, 2]);
  assert.equal(seasons[1].season, null);
  assert.equal(seasons[1].items[0].kind, 'series');
});

test('conserva favoritos e historial sin almacenar enlaces y reinicia el progreso al terminar', () => {
  const id = 'a'.repeat(64);
  let library = toggleFavorite(emptyLibrary(), `item:${id}`);
  library = toggleFavorite(library, 'series:Serie A');
  library = updateWatchProgress(library, id, 42, 100, false, 1000);
  const restored = readLibrary(JSON.stringify(library));
  assert.deepEqual(restored.favorites, [`item:${id}`, 'series:Serie A']);
  assert.equal(restored.history[id].position, 42);
  assert.ok(!JSON.stringify(restored).includes('https://'));
  const completed = updateWatchProgress(restored, id, 100, 100, true, 2000);
  assert.equal(completed.history[id].position, 0);
  assert.equal(completed.history[id].completed, true);
  assert.deepEqual(toggleFavorite(completed, 'series:Serie A').favorites, [`item:${id}`]);
  assert.throws(() => readLibrary('{"favorites":[],"history":{"bad":{"position":0}}}'));
});

test('utiliza descripción y portada explícitas sin publicar metadatos sensibles', () => {
  const items = parseVodPlaylist([
    '#EXTM3U',
    '#EXTINF:-1 group-title="Filmes" description="Sinopsis de prueba" poster="https://example.test/cover.jpg?token=fake",Película',
    'https://example.test/video.mp4',
    '#EXTINF:-1 group-title="Filmes" description="token=privado",Otra',
    'https://example.test/other.mp4',
  ].join('\n'));
  assert.equal(items[0].description, 'Sinopsis de prueba');
  assert.equal(items[0].hasPoster, true);
  assert.equal(publicVodItem(items[1]).description, undefined);
  assert.ok(!JSON.stringify(publicVodItem(items[0])).includes('token='));
});

test('comprueba MP4 parcial y no confunde HTTP 200 ni errores temporales con disponibilidad', async () => {
  const mp4 = Buffer.alloc(20);
  mp4.writeUInt32BE(16, 0);
  mp4.write('ftypisom', 4, 'ascii');
  const url = 'https://example.test/video.mp4';
  const signal = new AbortController().signal;
  const response: RemoteResponse = { status: 206, body: mp4, url };
  const get = async () => response;
  assert.equal((await inspectVod(url, signal, get)).status, 'active');
  response.status = 200;
  response.body = Buffer.from('<html>200</html>');
  await assert.rejects(inspectVod(url, signal, get));
  response.status = 403;
  await assert.rejects(inspectVod(url, signal, get));
  response.status = 410;
  response.url = 'https://other.example.test/expired';
  await assert.rejects(inspectVod(url, signal, get));
  response.url = url;
  assert.equal((await inspectVod(url, signal, get)).status, 'inactive');
});

test('comprueba un HLS VOD hasta su segmento sin descargar un vídeo completo', async () => {
  const url = 'https://example.test/movie.m3u8';
  const segment = Buffer.alloc(400);
  segment[0] = segment[188] = 0x47;
  const responses: Record<string, RemoteResponse> = {
    [url]: { status: 200, body: Buffer.from('#EXTM3U\n#EXTINF:4,\nsegment.ts\n'), url },
    'https://example.test/segment.ts': { status: 206, body: segment, url: 'https://example.test/segment.ts' },
  };
  const limits: number[] = [];
  const get = async (target: string, _signal: AbortSignal, limit: number) => {
    limits.push(limit);
    return responses[target];
  };
  assert.equal((await inspectVod(url, new AbortController().signal, get)).status, 'active');
  assert.ok(limits.every(limit => limit <= 512 * 1024));
  responses['https://example.test/segment.ts'].body = Buffer.from('not video');
  await assert.rejects(inspectVod(url, new AbortController().signal, get));
});

test('oculta URLs y rechaza referencias y sesiones alteradas', () => {
  process.env.VOD_PROXY_SECRET = randomBytes(32).toString('base64');
  const url = 'https://example.test/media?token=fake';
  const token = sealVodUrl(url);
  assert.ok(!token.includes('token=fake'));
  assert.equal(openVodUrl(token), url);
  const altered = (token[0] === 'A' ? 'B' : 'A') + token.slice(1);
  assert.throws(() => openVodUrl(altered));
  const session = createVodSession();
  assert.ok(hasVodSession(new Request('https://example.test/', { headers: { cookie: `m3ua_vod=${session}` } })));
  assert.ok(!hasVodSession(new Request('https://example.test/', { headers: { cookie: `m3ua_vod=${session}x` } })));
  const playlist = rewriteVodPlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key?token=fake"\n#EXTINF:4,\nseg.ts?token=fake\n', 'https://example.test/path/master.m3u8');
  assert.ok(!playlist.includes('token=fake'));
  const refs = [...playlist.matchAll(/\/api\/vod\/media\?t=([A-Za-z0-9_%+-]+)/g)];
  assert.equal(refs.length, 2);
  assert.equal(openVodUrl(decodeURIComponent(refs[1][1])), 'https://example.test/path/seg.ts?token=fake');
});

test('el proxy respeta rangos y rechaza respuestas incompletas', async () => {
  const url = 'https://example.test/video.mp4';
  const body = Buffer.alloc(20);
  let upstreamRange: string | undefined;
  const get = async (_url: string, _signal: AbortSignal, _limit: number, range?: string): Promise<RemoteResponse> => {
    upstreamRange = range;
    return { status: 206, url, body, headers: { 'content-range': 'bytes 0-19/1000', 'content-type': 'video/mp4' } };
  };
  const result = await serveVodMedia(new Request('https://app.test/', { headers: { range: 'bytes=0-' } }), url, get);
  assert.equal(upstreamRange, 'bytes=0-3145727');
  assert.equal(result.status, 206);
  assert.equal(result.headers.get('content-range'), 'bytes 0-19/1000');
  await assert.rejects(serveVodMedia(new Request('https://app.test/'), url, get));
  await assert.rejects(serveVodMedia(new Request('https://app.test/', { headers: { range: 'bytes=10-' } }), url, get));
  await assert.rejects(serveVodMedia(new Request('https://app.test/', { headers: { range: 'bytes=0-9' } }), url, get));
});
