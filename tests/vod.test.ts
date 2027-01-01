import { strict as assert } from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { inspectVod } from '../src/backend/services/checkVod';
import { createCombinedVodLoader, createVodCatalogLoader, mergeVodSources, parseVodPlaylist, publicVodItem } from '../src/backend/services/vodCatalog';
import { groupVodItems, groupVodSeasons, isInformationalVod } from '../src/shared/vodModel';
import { lookupWikidata } from '../src/backend/integrations/wikidata';
import { createVodSession, hasVodSession, openVodUrl, rewriteVodPlaylist, sealVodUrl } from '../src/backend/services/vodProxy';
import { referenceFingerprint, resolveVodReference, serveVodMedia, VodMediaError } from '../src/backend/services/vodMedia';
import { mediaErrorDetail, playbackType, samplePlaybackType } from '../src/shared/playbackFormat';
import { holdResponse } from '../src/backend/services/holdResponse';
import { GET as inspectMedia } from '../src/backend/controllers/media-info';

test('clasifica declaraciones, MIME, extensiones y muestras sin adivinar URLs ambiguas', () => {
  assert.equal(playbackType({ declared: 'hls', mime: 'video/mp4', url: 'https://example.test/a.mp4' }), 'hls');
  assert.equal(playbackType({ mime: 'application/vnd.apple.mpegurl; charset=utf-8', url: 'https://example.test/movie.mp4' }), 'hls');
  assert.equal(playbackType({ mime: 'video/mp4', url: 'https://example.test/stream.m3u8' }), 'file');
  assert.equal(playbackType({ url: 'https://example.test/live.M3U8?token=redacted' }), 'hls');
  assert.equal(playbackType({ url: 'https://example.test/movie.mov?format=m3u8' }), 'file');
  assert.equal(playbackType({ url: 'https://example.test/live?format=m3u8' }), 'unknown');
  assert.equal(playbackType({ mime: 'text/html', url: 'https://example.test/video.mp4' }), 'unknown');
  assert.equal(samplePlaybackType(Buffer.from('#EXTM3U\n#EXTINF:4,\n')), 'hls');
  assert.equal(samplePlaybackType(Buffer.from('<html>error</html>'), 'video/mp4'), 'unknown');
  assert.equal(samplePlaybackType(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), 'application/octet-stream'), 'file');
  assert.equal(mediaErrorDetail(4, 'DEMUXER_ERROR_COULD_NOT_OPEN https://secret.test/?token=hidden'), 'HTMLMediaElement: MediaError 4; DEMUXER_ERROR_COULD_NOT_OPEN.');
});

test('la inspección de formato rechaza identificadores y fuentes ajenos al catálogo', async () => {
  for (const url of [
    'https://app.test/api/media-info?kind=tv&id=http://127.0.0.1',
    `https://app.test/api/media-info?kind=tv&id=${'a'.repeat(64)}&sources=no-registrada`,
    `https://app.test/api/media-info?kind=vod&id=${'a'.repeat(64)}&sources=manual`,
  ]) assert.equal((await inspectMedia(new Request(url))).status, 400);
});
import { fetchPlaylist, fetchRaiserPlaylist } from '../src/backend/integrations/playlist';
import { emptyLibrary, readLibrary, toggleFavorite, updateWatchProgress } from '../src/shared/vodLibrary';
import { retryAfterDeadline } from '../src/backend/integrations/remote';
import type { RemoteResponse } from '../src/backend/integrations/remote';
import { sourceRegistry } from '../src/modules/tv/tvSources';
test('interpreta Retry-After en segundos y fecha HTTP', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(retryAfterDeadline('7200', now), now + 7200_000);
  assert.equal(retryAfterDeadline('Thu, 01 Jan 2026 03:00:00 GMT', now), now + 3 * 3600_000);
  assert.equal(retryAfterDeadline(undefined, now), now + 60_000);
});

test('una actualización vacía elimina resultados anteriores sin marcarlos disponibles', async () => {
  const entry = parseVodPlaylist('#EXTM3U\n#EXTINF:-1 group-title="Filmes",Prueba\nhttps://example.test/a.mp4\n')[0];
  let items = [entry];
  const load = createVodCatalogLoader(async () => items, true);
  assert.equal((await load()).items.length, 1);
  items = [];
  assert.equal((await load(true)).items.length, 0);
  assert.equal((await load()).items.length, 0);
});

test('registra Cinema y RaiserYT como fuentes VOD autorizadas', () => {
  for (const id of ['cinema', 'raiseryt']) {
    const source = sourceRegistry.find(entry => entry.id === id);
    assert.ok(source);
    assert.equal(source.kind, 'vod');
    assert.ok('authorized' in source && source.authorized);
    assert.equal(source.enabledByDefault, true);
  }
});

test('no registra las integraciones VOD retiradas', () => {
  for (const id of ['wikimedia-commons', 'blender-open-movies', 'youtube-oficial']) {
    assert.equal(sourceRegistry.some(source => source.id === id), false);
  }
});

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
  assert.equal('url' in publicVodItem(items[0]), false);
  assert.equal(isInformationalVod(items[0]), true);
  assert.equal(isInformationalVod({ kind: 'other' }), false);
  assert.equal(isInformationalVod({ kind: 'other', source: 'RaiserYT' }), true);
});

test('obtiene metadatos CC0 de Wikidata solo ante una coincidencia exacta y única', async () => {
  const search = {
    search: [{ id: 'Q100', label: 'Película de prueba' }, { id: 'Q101', label: 'Película de prueba extendida' }],
  };
  const entities = {
    entities: {
      Q100: {
        claims: {
          P31: [{ mainsnak: { datavalue: { value: { id: 'Q11424' } } } }],
          P577: [{ mainsnak: { datavalue: { value: { time: '+2020-01-01T00:00:00Z', precision: 11 } } } }],
          P2047: [{ mainsnak: { datavalue: { value: { amount: '+120', unit: 'http://www.wikidata.org/entity/Q7727' } } } }],
          P136: [{ mainsnak: { datavalue: { value: { id: 'Q200' } } } }],
        },
        descriptions: { es: { value: 'Descripción verificada' } },
      },
    },
  };
  const get = async (url: string) => {
    const params = new URL(url).searchParams;
    const result = params.get('action') === 'wbsearchentities' ? search
      : params.get('ids') === 'Q200' ? { entities: { Q200: { labels: { es: { value: 'Drama' } } } } }
        : entities;
    return { status: 200, body: Buffer.from(JSON.stringify(result)), url };
  };
  const metadata = await lookupWikidata('Película de prueba', 'movie', get);
  assert.equal(metadata.status, 'matched');
  assert.equal(metadata.year, 2020);
  assert.equal(metadata.durationSeconds, 7200);
  assert.equal(metadata.description, 'Descripción verificada');
  assert.deepEqual(metadata.genres, ['Drama']);
  assert.equal(metadata.sourceUrl, 'https://www.wikidata.org/wiki/Q100');
  assert.equal(metadata.attribution, 'Wikidata, datos estructurados CC0');

  const ambiguous = await lookupWikidata('Película de prueba', 'movie', async url => {
    const params = new URL(url).searchParams;
    const result = params.get('action') === 'wbsearchentities'
      ? { search: [{ id: 'Q100', label: 'Película de prueba' }, { id: 'Q102', label: 'Película de prueba' }] }
      : { entities: Object.fromEntries(['Q100', 'Q102'].map(id => [id, {
        claims: { P31: [{ mainsnak: { datavalue: { value: { id: 'Q11424' } } } }] },
      }])) };
    return { status: 200, body: Buffer.from(JSON.stringify(result)), url };
  });
  assert.equal(ambiguous.status, 'ambiguous');
  assert.equal(ambiguous.sourceUrl, undefined);
});

test('clasifica las películas y episodios de RaiserYT sin asumir disponibilidad', () => {
  const items = parseVodPlaylist([
    '#PLAYLISTV: pltv-name="Prueba"',
    '#EXTINF:-1 group-title="Filmes Lançamentos" tvg-logo="https://example.test/cover.jpg" year="2020",Una película',
    'https://example.test/movie.mp4',
    '#EXTINF:-1 group-title="Una serie Temporada 2",Episodio 3',
    'https://example.test/episode.mp4',
  ].join('\n'), 'RaiserYT');
  assert.equal(items[0].kind, 'movie');
  assert.equal(items[0].year, 2020);
  assert.equal(items[0].source, 'RaiserYT');
  assert.equal(items[1].kind, 'episode');
  assert.equal(items[1].seriesName, 'Una serie');
  assert.equal(items[1].season, 2);
  assert.equal(items[1].episode, 3);
  assert.equal('availability' in items[0], false);
});

test('unifica URLs idénticas conservando procedencia y no descarta URLs distintas', () => {
  const cinema = parseVodPlaylist('#EXTM3U\n#EXTINF:-1 group-title="Filmes",Título\nhttps://example.test/a.mp4');
  const raiser = parseVodPlaylist([
    '#PLAYLISTV:',
    '#EXTINF:-1 group-title="Filmes" tvg-logo="https://example.test/cover.jpg",Título',
    'https://example.test/a.mp4',
    '#EXTINF:-1 group-title="Filmes",Título',
    'https://example.test/b.mp4',
  ].join('\n'), 'RaiserYT');
  const merged = mergeVodSources([cinema, raiser]);
  assert.equal(merged.length, 2);
  assert.deepEqual(merged[0].sources, ['Cinema.m3u', 'RaiserYT']);
  assert.equal(merged[0].id, cinema[0].id);
  assert.equal(merged[0].hasPoster, true);
  assert.equal(merged[1].url, 'https://example.test/b.mp4');
  assert.equal(cinema[0].hasPoster, false);
  assert.ok(!JSON.stringify(publicVodItem(merged[0])).includes('example.test'));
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

test('exige contenido íntegro y cabecera explícita para la revisión RaiserYT', async () => {
  const content = '#PLAYLISTV: prueba\n#EXTINF:-1,Prueba\nhttps://example.test/a.mp4';
  const body = Buffer.from(content);
  const digest = createHash('sha256').update(body).digest('hex');
  const response: RemoteResponse = { status: 200, body, url: 'https://gist.githubusercontent.com/a' };
  assert.equal(await fetchRaiserPlaylist(response.url, digest, async () => response), content);
  await assert.rejects(fetchRaiserPlaylist(response.url, digest, async () => ({ ...response, truncated: true })), /completa/);
  await assert.rejects(fetchRaiserPlaylist(response.url, digest, async () => ({ ...response, body: body.subarray(0, -1) })), /incompleta/);
  await assert.rejects(fetchRaiserPlaylist(response.url, digest, async () => ({ ...response, status: 503 })), /descargar/);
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

test('mantiene una fuente VOD disponible si falla otra y comunica el fallo', async () => {
  const items = parseVodPlaylist('#EXTM3U\n#EXTINF:-1 group-title="Filmes",Película\nhttps://example.test/a.mp4');
  const load = createCombinedVodLoader([
    { name: 'Cinema.m3u', load: async () => ({ items, version: 'v1', updatedAt: '2026-01-01' }) },
    { name: 'RaiserYT', load: async () => { throw new Error('fallo'); } },
  ]);
  const catalog = await load(true);
  assert.equal(catalog.items.length, 1);
  assert.match(catalog.warning || '', /RaiserYT/);
  const failed = createCombinedVodLoader([{ name: 'fallida', load: async () => { throw new Error('fallo'); } }]);
  await assert.rejects(failed(), /ninguna fuente/);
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

test('comprueba la cabecera WebM sin confundir HTML con vídeo', async () => {
  const url = 'https://example.test/video.webm';
  const response: RemoteResponse = { status: 206, url, body: Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), headers: { 'content-type': 'video/webm' } };
  assert.equal((await inspectVod(url, AbortSignal.timeout(1000), async () => response)).status, 'active');
  response.headers = { 'content-type': 'text/html' };
  await assert.rejects(inspectVod(url, AbortSignal.timeout(1000), async () => response));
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

test('resuelve manifiestos públicos por índices sin contraseña ni secreto', async () => {
  const saved = process.env.VOD_PROXY_SECRET;
  delete process.env.VOD_PROXY_SECRET;
  try {
    const root = 'https://example.test/master.m3u8';
    const variant = 'https://example.test/live/variant.m3u8';
    const responses: Record<string, RemoteResponse> = {
      [root]: { status: 200, url: root, body: Buffer.from('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nlive/variant.m3u8\n') },
      [variant]: { status: 200, url: variant, body: Buffer.from('#EXTM3U\n#EXTINF:4,\nseg.ts?token=fake\n') },
    };
    const get = async (target: string) => responses[target];
    const output = await serveVodMedia(new Request('https://app.test/'), root, get, (url, index) => `/api/vod/media?id=${'a'.repeat(64)}&ref=${index}-${referenceFingerprint(url)}`);
    const manifest = await output.text();
    assert.match(manifest, /&ref=0-[a-f0-9]{16}/);
    assert.ok(!manifest.includes('example.test'));
    const segment = 'https://example.test/live/seg.ts?token=fake';
    const steps = [{ index: 0, fingerprint: referenceFingerprint(variant) }, { index: 0, fingerprint: referenceFingerprint(segment) }];
    assert.equal(await resolveVodReference(root, steps, get), segment);
    await assert.rejects(resolveVodReference(root, [{ ...steps[0], index: 1 }], get), /inexistente/);
    await assert.rejects(resolveVodReference(root, Array(5).fill(steps[0]), get), /inválida/);
    await assert.rejects(resolveVodReference(root, [{ ...steps[0], fingerprint: '0'.repeat(16) }], get), /cambiado/);
    responses[root].truncated = true;
    await assert.rejects(resolveVodReference(root, [steps[0]], get), /incompleto/);
    await assert.rejects(resolveVodReference(root, [steps[0]], async url => ({
      status: 429, url, body: Buffer.alloc(0), headers: { 'retry-after': '600' },
    })), error => error instanceof VodMediaError && error.status === 429 && error.retryAfter === '600');
  } finally {
    if (saved === undefined) delete process.env.VOD_PROXY_SECRET; else process.env.VOD_PROXY_SECRET = saved;
  }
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

test('el proxy transmite segmentos TS grandes por rangos validados y acotados', async () => {
  const url = 'https://example.test/segment.ts';
  const size = 4 * 1024 * 1024;
  const ranges: (string | undefined)[] = [];
  const get = async (_url: string, _signal: AbortSignal, limit: number, header?: string): Promise<RemoteResponse> => {
    ranges.push(header);
    const start = header ? Number(/^bytes=(\d+)-/.exec(header)?.[1]) : 0;
    const end = Math.min(start + limit - 1, size - 1);
    return { status: 206, url, body: Buffer.alloc(end - start + 1, start ? 2 : 1),
      headers: { 'content-range': `bytes ${start}-${end}/${size}`, etag: '"version-1"', 'content-type': 'video/mp2t' } };
  };
  const result = await serveVodMedia(new Request('https://app.test/'), url, get);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('content-length'), String(size));
  assert.equal(result.headers.get('content-range'), null);
  const body = new Uint8Array(await result.arrayBuffer());
  assert.equal(body.length, size);
  assert.equal(body[0], 1);
  assert.equal(body[3 * 1024 * 1024], 2);
  assert.deepEqual(ranges, [undefined, 'bytes=3145728-4194303']);
});

test('segmentos grandes rechazan cambios de origen y cancelan sin descargar más bloques', async () => {
  const url = 'https://example.test/segment.ts';
  const first = Buffer.alloc(3 * 1024 * 1024);
  let requests = 0;
  const get = async (): Promise<RemoteResponse> => {
    requests++;
    return requests === 1
      ? { status: 206, url, body: first, headers: { 'content-range': `bytes 0-${first.length - 1}/${first.length + 10}`, etag: '"v1"' } }
      : { status: 206, url, body: Buffer.alloc(10), headers: { 'content-range': `bytes ${first.length}-${first.length + 9}/${first.length + 10}`, etag: '"v2"' } };
  };
  const response = await serveVodMedia(new Request('https://app.test/'), url, get);
  await assert.rejects(response.arrayBuffer(), /No se pudo completar/);
  requests = 0;
  const cancelled = await serveVodMedia(new Request('https://app.test/'), url, get);
  const reader = cancelled.body!.getReader();
  await reader.read();
  await reader.cancel();
  assert.equal(requests, 1);
  await assert.rejects(serveVodMedia(new Request('https://app.test/'), url, async () => ({
    status: 206, url, body: first, headers: { 'content-range': `bytes 0-${first.length - 1}/${17 * 1024 * 1024}`, etag: '"v1"' },
  })), /límite/);
});

test('el turno de concurrencia permanece ocupado hasta terminar, cancelar o desconectar', async () => {
  let releases = 0;
  const normal = holdResponse(new Response('contenido'), new AbortController().signal, () => { releases++; });
  assert.equal(releases, 0);
  assert.equal(await normal.text(), 'contenido');
  assert.equal(releases, 1);
  let cancelled = false;
  const controller = new AbortController();
  const source = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  const interrupted = holdResponse(new Response(source), controller.signal, () => { releases++; });
  controller.abort();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(cancelled, true);
  assert.equal(releases, 2);
  await interrupted.body?.cancel();
  assert.equal(releases, 2);
});

test('el proxy acepta un manifiesto completo solicitado con Range y rechaza uno parcial', async () => {
  const url = 'https://example.test/master.m3u8';
  const body = Buffer.from('#EXTM3U\n#EXTINF:4,\nsegment.ts\n');
  const get = async () => ({
    status: 206, url, body, headers: { 'content-range': `bytes 0-${body.length - 1}/${body.length}` },
  });
  const request = new Request('https://app.test/', { headers: { range: 'bytes=0-' } });
  const result = await serveVodMedia(request, url, get, () => '/segment');
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('content-type'), 'application/vnd.apple.mpegurl');
  assert.equal(result.headers.get('content-range'), null);
  assert.match(await result.text(), /\/segment/);
  await assert.rejects(serveVodMedia(request, url, async () => ({
    status: 206, url, body, headers: { 'content-range': `bytes 0-${body.length - 1}/${body.length + 20}` },
  }), () => '/segment'), /incompleto/);
});

test('el proxy comunica el límite del proveedor y su tiempo de espera', async () => {
  const url = 'https://upload.wikimedia.org/example.webm';
  const result = await serveVodMedia(new Request('https://app.test/'), url, async () => ({
    status: 429, url, body: Buffer.alloc(0), headers: { 'retry-after': '600' },
  }));
  assert.equal(result.status, 429);
  assert.equal(result.headers.get('retry-after'), '600');
});

test('el proxy comunica errores HTTP y rangos inválidos sin revelar datos del origen', async () => {
  const url = 'https://example.test/video?token=secret';
  for (const status of [400, 403, 404, 410, 416, 429, 503]) {
    const result = await serveVodMedia(new Request('https://app.test/'), url, async () => ({
      status, url, body: Buffer.from('token=secret'), headers: { 'retry-after': '60', 'content-range': 'bytes */1000' },
    }));
    assert.equal(result.status, status);
    assert.ok(!(await result.text()).includes('secret'));
    assert.equal(result.headers.get('retry-after'), status === 429 || status === 503 ? '60' : null);
    if (status === 416) assert.equal(result.headers.get('content-range'), 'bytes */1000');
  }
  await assert.rejects(serveVodMedia(new Request('https://app.test/', { headers: { range: 'bytes=0-1,4-5' } }), url, async () => {
    throw new Error('No debe consultar el origen');
  }), /Rango no admitido/);
  await assert.rejects(serveVodMedia(new Request('https://app.test/'), url, async () => ({
    status: 200, url, body: Buffer.from('<html>error</html>'), headers: { 'content-type': 'text/html' },
  })), /no devolvió contenido multimedia/);
  const segment = await serveVodMedia(new Request('https://app.test/'), url, async () => ({
    status: 200, url: 'https://example.test/segment.ts', body: Buffer.from('segment'),
    headers: { 'content-type': 'application/octet-stream' },
  }));
  assert.equal(segment.headers.get('content-type'), 'video/mp2t');
});
