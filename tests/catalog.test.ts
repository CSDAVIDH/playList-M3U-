import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { getCatalog, mergeChannels } from '../src/backend/services/catalog';
import { parseM3U } from '../src/modules/catalog/parseM3U';
import { checkStream, inspectHls, inspectLive, runStreamCheck, RemoteResponse } from '../src/backend/services/checkStream';
import { combineStoredTvAvailability, confirmTvPlayback, mergeTvResult, readTvAvailability } from '../src/modules/tv/tvAvailability';
import { sourceRegistry, tvSources } from '../src/modules/tv/tvSources';
import { inspectFreeCodecs } from '../src/backend/services/sourceInspection';
import { getRemote } from '../src/backend/integrations/remote';
import { handleAvailability } from '../src/backend/services/serverAvailability';
import { acquireLocal, allowLocal } from '../src/backend/services/localLimits';
import { fetchRegisteredTvPlaylist } from '../src/backend/integrations/playlist';
import { countryFlag, countryGroup, countryName, VARIED } from '../src/modules/tv/tvCountries';
import { createChannelForReview, hasPublicationRights, parseJsonChannel } from '../src/modules/catalog/jsonChannel';
import { acceptReviewChannel, channelConflicts, confirmJsonChannelPlayback, editJsonChannel, emptyJsonCatalog, localTvChannels, readJsonCatalog, recordJsonChannelCheck, rejectReviewChannel, restoreRejectedChannel, reviewConflicts, stageJsonChannels, stageM3uChannels } from '../src/modules/catalog/jsonCatalog';
import { createContentSource, readContentSources, sourceTvChannels, sourceUrl, sourceVodEntries, updateContentSource } from '../src/modules/catalog/contentSources';
import type { ContentDestination } from '../src/modules/catalog/contentSources';
import { visibleOriginalVod } from '../src/shared/vodModel';
import { POST as importSource } from '../src/backend/controllers/sources/import';
import { POST as prepareSourcePlayback } from '../src/backend/controllers/sources/playback';
import { allowedSourceRequest } from '../src/backend/services/sourceRequest';
import { combineIndividuals, createIndividual, detectIndividualFormat, importIndividuals, individualDuplicates, individualFile, individualLiveChannels, individualVodEntries, readIndividualFile, readIndividuals } from '../src/modules/catalog/individualCatalog';
import { initialIndividuals } from '../src/backend/services/individualSeeds';
import type { IndividualType } from '../src/modules/catalog/individualCatalog';
import { playbackType } from '../src/shared/playbackFormat';
import { radioChannels } from '../src/modules/radio/channels';
import { emptyLibrary, readLibrary, toggleFavorite, updateWatchProgress } from '../src/shared/vodLibrary';

const individualFixture = (type: IndividualType, url: string, id: string = type) => createIndividual({
  id, type, name: `Contenido ficticio ${type}`, streamUrl: url, logo: null, country: 'BO',
  category: null, language: 'es', epgId: null, source: { id: 'fuente ficticia', originalId: `original-${id}` },
  metadata: type === 'series' ? { seriesName: 'Serie ficticia', season: '1', episode: '2' } : {},
  licenseVerified: true, redistributionAllowed: true,
});

test('registra cuatro contenidos ficticios en catálogos separados sin confirmar reproducción', () => {
  const tv = individualFixture('live_tv', 'https://example.invalid/tv.m3u8');
  const movie = individualFixture('movies', 'https://example.invalid/pelicula.mp4');
  const series = individualFixture('series', 'https://example.invalid/episodio.webm');
  const radio = individualFixture('radio', 'https://example.invalid/radio.mp3');
  const records = [tv, movie, series, radio];
  assert.deepEqual(records.map(item => item.format), ['hls', 'mp4', 'webm', 'mp3']);
  assert.ok(records.every(item => item.status === 'pending' && !item.redistributionAllowed && !item.playbackVerified));
  assert.equal(individualLiveChannels(records, 'live_tv').channels[0].url, tv.streamUrl);
  assert.equal(individualLiveChannels(records, 'radio').channels[0].url, radio.streamUrl);
  const radioView = radioChannels([], records);
  assert.equal(radioView.channels.length, 1);
  assert.equal(radioView.channels[0].url, radio.streamUrl);
  assert.equal(radioView.channels[0].directPlayback, true);
  assert.ok(radioView.availability[radioView.channels[0].id]);
  assert.equal(radioChannels([], [{ ...radio, enabled: false }]).channels.length, 0);
  assert.deepEqual(individualVodEntries(records).map(item => item.kind), ['movie', 'episode']);
  assert.equal(individualVodEntries(records)[1].seriesName, 'Serie ficticia');
  assert.equal(individualVodEntries(records)[1].episode, 2);
  assert.equal(detectIndividualFormat('https://rtp.noxun.net/hls720/stream3.m3u8'), 'hls');
  assert.equal(detectIndividualFormat('https://example.invalid/directo'), 'unknown');
  assert.equal(playbackType({ url: 'https://example.invalid/radio.wav' }), 'file');
  assert.equal(playbackType({ url: 'https://example.invalid/directo' }), 'unknown');
  assert.equal(individualLiveChannels([{ ...tv, enabled: false }], 'live_tv').channels.length, 0);
  assert.equal(individualVodEntries([{ ...movie, enabled: false }]).length, 0);
});

test('el historial y favoritos de VOD individual se recuperan tras recargar', () => {
  const movie = individualFixture('movies', 'https://example.invalid/pelicula.mp4', 'película 1');
  const episode = individualFixture('series', 'https://example.invalid/episodio.mp4', 'episodio 1');
  const [movieEntry, episodeEntry] = individualVodEntries([movie, episode]);
  let library = toggleFavorite(emptyLibrary(), `item:${movieEntry.id}`);
  library = updateWatchProgress(library, episodeEntry.id, 42, 100, false, 1000);
  const restored = readLibrary(JSON.stringify(library));
  assert.deepEqual(restored, library);
  assert.throws(() => readLibrary(JSON.stringify({ favorites: ['item:individual:%ZZ'], history: {} })));
});

test('ediciones locales y exportación JSON preservan identificadores, procedencia y duplicados', () => {
  const initial = individualFixture('movies', 'https://example.invalid/movie.mp4');
  const edited = { ...initial, name: 'Título editado', enabled: false };
  assert.equal(combineIndividuals([initial], readIndividuals(JSON.stringify([edited])))[0].name, 'Título editado');
  const imported = readIndividualFile(JSON.stringify(individualFile('movies', [edited])), true);
  assert.equal(imported.records[0].enabled, false);
  assert.equal(imported.records[0].source.originalId, 'original-movies');
  assert.equal(imported.records[0].status, 'pending');
  assert.equal(importIndividuals([edited], imported).duplicates, 1);
  assert.equal(importIndividuals([], imported).records[0].name, 'Título editado');
  const alternative = individualFixture('movies', 'https://EXAMPLE.invalid:443/movie.mp4#otro', 'otro');
  assert.equal(individualDuplicates(alternative, [edited]).length, 1);
  assert.throws(() => readIndividualFile(JSON.stringify({ version: 1, type: 'radio', records: [edited] }), true));
  assert.throws(() => individualFixture('radio', 'https://user:password@example.invalid/audio'));
});

test('actualiza una lista JSON versionada manteniendo procedencia y registros existentes', () => {
  const entry = individualFixture('movies', 'https://example.invalid/pelicula.mp4');
  const source = sourceFixture('movies', 'json');
  const raw = JSON.stringify(individualFile('movies', [entry]));
  const first = updateContentSource(source, raw, '2026-01-01T00:00:00.000Z');
  const second = updateContentSource(first, raw, '2026-01-02T00:00:00.000Z');
  assert.equal(second.format, 'json');
  assert.equal(second.records.length, 1);
  assert.equal(second.records[0].channel.id, first.records[0].channel.id);
  assert.equal(second.records[0].channel.metadata['m3ua-original-source'], 'fuente ficticia');
  assert.equal(second.records[0].channel.source.originalId, 'original-movies');
  assert.throws(() => updateContentSource(sourceFixture('radio', 'json-radio'), raw, '2026-01-02T00:00:00.000Z'));
  const disabled = updateContentSource(source, JSON.stringify(individualFile('movies', [{ ...entry, enabled: false }])), '2026-01-01T00:00:00.000Z');
  assert.equal(disabled.records[0].channel.enabled, false);
  assert.equal(sourceVodEntries([disabled]).length, 0);
  const emptied = updateContentSource(second, JSON.stringify(individualFile('movies', [])), '2026-01-03T00:00:00.000Z');
  assert.equal(emptied.records[0].missing, true);
});

const sourceFixture = (destination: ContentDestination, suffix: string) => createContentSource({
  name: `Fuente ficticia ${suffix}`, url: `https://example.invalid/${suffix}.m3u`, destination, country: 'ES', category: null,
}, `fuente-ficticia-${suffix}`);
const playlistFixture = (group: string, title: string, url: string) =>
  `#EXTM3U\n#EXTINF:-1 tvg-id="id-original" group-title="${group}",${title}\n${url}\n`;

test('Radio Fides queda pendiente, deshabilitada y con procedencia al exportar JSON', () => {
  const record = initialIndividuals().find(item => item.id === 'radio-fides-lapaz');
  assert.ok(record);
  assert.equal(record.type, 'radio');
  assert.equal(record.enabled, false);
  assert.equal(record.status, 'pending');
  assert.equal(record.playbackVerified, false);
  assert.equal(record.licenseVerified, false);
  assert.equal(record.redistributionAllowed, false);
  assert.equal(record.streamUrl, 'https://usa7.fastcast4u.com/proxy/grflores?mp=/1');
  assert.equal(record.metadata['reference-url'], 'https://onlineradiobox.com/bo/genre/news/?cs=bo.radiofideslapaz&played=1');

  const restored = readIndividualFile(JSON.stringify(individualFile('radio', [record])), true).records[0];
  assert.equal(restored.id, record.id);
  assert.equal(restored.source.originalId, 'bo.radiofideslapaz');
  assert.equal(restored.status, 'pending');
  assert.equal(restored.enabled, false);
});

test('radio combina fuentes e individuales sin habilitar emisoras desactivadas', () => {
  const source = updateContentSource(sourceFixture('radio', 'emisoras'), playlistFixture('Radio', 'Emisora ficticia', 'https://example.invalid/radio.m3u8'), '2026-01-01T00:00:00Z');
  const record = individualFixture('radio', 'https://example.invalid/otra.mp3');
  const view = radioChannels([source], [record, { ...record, id: 'disabled', enabled: false }]);
  assert.equal(view.channels.length, 2);
  assert.ok(view.channels.every(channel => channel.directPlayback && view.availability[channel.id]));
});

test('catálogos históricos conservan TV y radio con URLs separadas y procedencia', () => {
  const records = initialIndividuals();
  const tv = records.filter(record => record.type === 'live_tv');
  const radio = records.filter(record => record.type === 'radio' && record.enabled);
  assert.ok(tv.length > 0 && radio.length > 0);
  const tvUrls = new Set(tv.flatMap(record => (record.streamAlternatives || [{ url: record.streamUrl }]).map(item => item.url)));
  const radioUrls = new Set(radio.flatMap(record => (record.streamAlternatives || [{ url: record.streamUrl }]).map(item => item.url)));
  assert.ok([...tvUrls].every(url => !radioUrls.has(url)));
  assert.ok([...tv, ...radio].every(record => record.status === 'pending' && !record.playbackVerified));
  assert.ok(radio.some(record => (record.provenance?.length || 0) > 1));
  const radioView = radioChannels([], records);
  assert.ok(radioView.channels.length > 0);
  assert.ok(radioView.channels.every(channel => channel.directPlayback && radioUrls.has(channel.url)));
  const alternative = radioView.channels.find(channel => channel.alternatives.length > 1);
  assert.ok(alternative);
  assert.ok(alternative.alternatives.every(item => radioUrls.has(item.url) && radioView.availability[item.id]));
});

test('catálogo individual conserva y valida procedencia y alternativas', () => {
  const record = individualFixture('radio', 'https://example.invalid/a.m3u8');
  const parsed = readIndividuals(JSON.stringify([{ ...record,
    provenance: [{ sourceId: 'origen-a', originalId: 'radio-a' }, { sourceId: 'origen-b', originalId: 'radio-b' }],
    streamAlternatives: [{ url: record.streamUrl, sourceIds: ['origen-a'] }, { url: 'https://example.invalid/b.m3u8', sourceIds: ['origen-b'] }],
  }]))[0];
  assert.equal(parsed.provenance?.length, 2);
  assert.equal(individualLiveChannels([parsed], 'radio').channels[0].alternatives.length, 2);
  assert.throws(() => readIndividuals(JSON.stringify([{ ...parsed,
    streamAlternatives: [{ url: 'https://user:pass@example.invalid/a', sourceIds: ['origen-a'] }],
  }])));
});

test('fuentes ficticias alimentan exclusivamente su destino y conservan sus datos tras recargar', () => {
  const tv = updateContentSource(sourceFixture('live_tv', 'tv'), playlistFixture('TV', 'Canal ficticio', 'https://example.invalid/tv.m3u8'), '2026-01-01T00:00:00Z');
  const movie = updateContentSource(sourceFixture('movies', 'movie'), playlistFixture('Películas', 'Película ficticia', 'https://example.invalid/movie.mp4'), '2026-01-01T00:00:00Z');
  const series = updateContentSource(sourceFixture('series', 'series'), playlistFixture('Series', 'Serie ficticia S01E01', 'https://example.invalid/episode.mp4'), '2026-01-01T00:00:00Z');
  const sources = readContentSources(JSON.stringify([tv, movie, series]));
  const channels = sourceTvChannels(sources);
  const entries = sourceVodEntries(sources);
  assert.equal(channels.channels.length, 1);
  assert.equal(channels.channels[0].name, 'Canal ficticio');
  assert.equal(channels.channels[0].localChannel?.source.originalId, 'id-original');
  assert.equal(channels.availability[channels.channels[0].id].status, 'pending');
  assert.deepEqual(entries.map(entry => entry.kind), ['movie', 'episode']);
  assert.equal('url' in entries[0].localSource, false);
  assert.ok(!JSON.stringify(entries).includes('example.invalid/movie.mp4'));
  assert.equal(sourceTvChannels([{ ...tv, enabled: false }]).channels.length, 0);
  assert.equal(sourceVodEntries([{ ...movie, enabled: false }, { ...series, enabled: false }]).length, 0);
  assert.equal(readContentSources(JSON.stringify(sources))[0].records[0].channel.status, 'pending');
});

test('actualizar una fuente conserva ediciones, evita duplicados y aparta registros ausentes', () => {
  const original = updateContentSource(sourceFixture('movies', 'actualizable'), playlistFixture('Películas', 'Original', 'https://example.invalid/a.mp4'), '2026-01-01T00:00:00Z');
  const edited = { ...original, name: 'Nombre editado', records: original.records.map(record => ({ ...record, channel: { ...record.channel, name: 'Título editado' } })) };
  const refreshed = updateContentSource(edited, playlistFixture('Películas', 'Nombre remoto cambiado', 'https://EXAMPLE.invalid:443/a.mp4#nuevo'), '2026-01-02T00:00:00Z');
  assert.equal(refreshed.records.length, 1);
  assert.equal(refreshed.records[0].channel.name, 'Título editado');
  assert.equal(refreshed.records[0].channel.streamUrl, 'https://example.invalid/a.mp4');
  assert.equal(refreshed.records[0].channel.id, original.records[0].channel.id);
  const missing = updateContentSource(refreshed, playlistFixture('Películas', 'Otro', 'https://example.invalid/b.mp4'), '2026-01-03T00:00:00Z');
  assert.equal(missing.records.length, 2);
  assert.equal(missing.records.find(item => item.channel.id === original.records[0].channel.id)?.missing, true);
  assert.equal(sourceVodEntries([missing]).length, 1);
});

test('importa una fuente mixta una vez, separa vistas y mantiene ambiguos para revisión', () => {
  const raw = '#EXTM3U\n'
    + '#EXTINF:-1 tvg-id="pelicula-1" group-title="Películas",Película ficticia\nhttps://example.invalid/a.mp4\n'
    + '#EXTINF:-1 tvg-id="serie-1" group-title="Series" pltv-subgroup="Serie ficticia",Serie ficticia S01E01\nhttps://example.invalid/b.mp4\n'
    + '#EXTINF:-1 tvg-id="duda-1" group-title="Documentales",Contenido ambiguo\nhttps://example.invalid/c.mp4\n'
    + '#EXTINF:-1 group-title="Películas",Duplicado\nhttps://EXAMPLE.invalid:443/a.mp4#duplicado\n';
  const source = updateContentSource(sourceFixture('movies', 'mixta'), raw, '2026-01-01T00:00:00Z');
  assert.equal(source.mixed, true);
  assert.equal(source.duplicates, 1);
  assert.equal(source.records.length, 3);
  assert.deepEqual(source.records.map(record => record.contentType), ['movies', 'series', null]);
  assert.ok(source.records.every(record => record.channel.status === 'pending'));
  assert.deepEqual(sourceVodEntries([readContentSources(JSON.stringify([source]))[0]]).map(entry => entry.kind), ['movie', 'episode']);
  const previous = source.records[0].channel;
  const edited = { ...source, records: source.records.map(record => record.channel.id === previous.id
    ? { ...record, channel: { ...record.channel, name: 'Edición conservada' } }
    : record.contentType === null ? { ...record, contentType: 'series' as const } : record) };
  const reduced = updateContentSource(edited, '#EXTM3U\n#EXTINF:-1 group-title="Series",Serie ficticia S01E01\nhttps://example.invalid/b.mp4\n', '2026-01-02T00:00:00Z');
  assert.equal(reduced.records.find(record => record.channel.id === previous.id)?.missing, true);
  const restored = updateContentSource(reduced, raw, '2026-01-03T00:00:00Z');
  assert.equal(restored.records.length, 3);
  assert.equal(restored.records.find(record => record.channel.id === previous.id)?.channel.name, 'Edición conservada');
  assert.equal(restored.records.find(record => record.channel.id === previous.id)?.missing, false);
  assert.equal(restored.records.find(record => record.channel.name === 'Contenido ambiguo')?.contentType, 'series');
  assert.equal(restored.records.find(record => record.channel.name === 'Contenido ambiguo')?.channel.status, 'pending');
});

test('una fuente mixta JSON conserva procedencia y aparta pistas contradictorias', () => {
  const movie = individualFixture('movies', 'https://example.invalid/m.mp4', 'id-pelicula');
  const episode = individualFixture('series', 'https://example.invalid/s.mp4', 'id-serie');
  const mixed = updateContentSource(sourceFixture('movies', 'mixta-json'), JSON.stringify([movie, episode]), '2026-01-01T00:00:00Z');
  assert.equal(mixed.mixed, true);
  assert.deepEqual(mixed.records.map(record => record.contentType), ['movies', 'series']);
  assert.deepEqual(mixed.records.map(record => record.channel.source.originalId), ['original-id-pelicula', 'original-id-serie']);
  assert.ok(mixed.records.every(record => record.channel.metadata['m3ua-original-source'] === 'fuente ficticia'));
  assert.equal(sourceVodEntries([mixed])[1].episode, 2);
  assert.equal(sourceVodEntries([mixed])[1].seriesName, 'Serie ficticia');
  const contradiction = updateContentSource(sourceFixture('movies', 'conflicto'), JSON.stringify([{ ...movie, category: 'Series' }]), '2026-01-01T00:00:00Z');
  assert.equal(contradiction.records[0].contentType, null);
  assert.equal(sourceVodEntries([contradiction]).length, 0);
  const duplicate = updateContentSource(sourceFixture('movies', 'duplicada'), '\uFEFF' + JSON.stringify([
    movie, { ...episode, streamUrl: movie.streamUrl, enabled: false },
  ]), '2026-01-01T00:00:00Z');
  assert.equal(duplicate.records.length, 1);
  assert.equal(duplicate.duplicates, 1);
  assert.equal(duplicate.records[0].contentType, null);
  assert.equal(duplicate.records[0].channel.source.originalId, 'original-id-pelicula');
  assert.equal(duplicate.records[0].channel.enabled, true);
});

test('rechaza fuentes no admitidas y contenido declarado para otro destino', () => {
  const tv = sourceFixture('live_tv', 'invalida');
  assert.throws(() => updateContentSource(tv, '#EXTM3U\n#EXT-X-TARGETDURATION:3\n', '2026-01-01T00:00:00Z'), /HLS/);
  assert.throws(() => updateContentSource(tv, playlistFixture('Series', 'Episodio', 'https://example.invalid/e.mp4'), '2026-01-01T00:00:00Z'), /otro tipo/);
  assert.throws(() => updateContentSource(tv, 'esto no es M3U', '2026-01-01T00:00:00Z'), /M3U/);
  assert.throws(() => sourceUrl('https://user:password@example.invalid/list.m3u'));
  assert.throws(() => sourceUrl('http://example.invalid:8080/list.m3u'));
  assert.throws(() => sourceUrl('https://example.invalid/list.m3u?token=secreto'));
  assert.throws(() => readContentSources(JSON.stringify([{ ...tv, records: [{ channel: {}, missing: false }] }])));
});

test('las vistas originales de películas y series son independientes sin ocultar otras fuentes', () => {
  const source = updateContentSource(sourceFixture('movies', 'vista'), playlistFixture('Películas', 'Ficción', 'https://example.invalid/a.mp4'), '2026-01-01T00:00:00Z');
  const entry = sourceVodEntries([source])[0];
  const original = { ...entry, source: 'Cinema.m3u', sources: ['Cinema.m3u', 'RaiserYT'] };
  assert.equal(visibleOriginalVod(original, ['Cinema.m3u:movies']), true);
  assert.equal(visibleOriginalVod(original, ['Cinema.m3u:movies', 'RaiserYT:movies']), false);
  assert.equal(visibleOriginalVod({ ...original, kind: 'episode' }, ['Cinema.m3u:movies', 'RaiserYT:movies']), true);
});

test('las rutas de fuentes rechazan formularios externos, credenciales y destinos locales', async () => {
  assert.equal(allowedSourceRequest(new Request('http://localhost:3478/api/sources', { method: 'POST', headers: { host: '127.0.0.1:3478', 'content-type': 'application/json; charset=utf-8', origin: 'http://127.0.0.1:3478' } })), true);
  for (const handler of [importSource, prepareSourcePlayback]) {
    const form = await handler(new Request('https://m3ua.example/api/sources', { method: 'POST', headers: { 'content-type': 'text/plain', origin: 'https://evil.example' }, body: '{}' }));
    assert.equal(form.status, 403);
    const crossOrigin = await handler(new Request('https://m3ua.example/api/sources', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: '{}' }));
    assert.equal(crossOrigin.status, 403);
  }
  const credentials = await importSource(new Request('https://m3ua.example/api/sources', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'http://user:password@example.invalid/list.m3u' }) }));
  assert.equal(credentials.status, 400);
  const local = await importSource(new Request('https://m3ua.example/api/sources', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'http://127.0.0.1/list.m3u' }) }));
  assert.equal(local.status, 502);
});

const fictionalChannel = {
  id: 'canal-ficticio-1',
  name: '  Canal   ficticio  ',
  country: 'es',
  category: '  Noticias  ',
  language: 'es',
  logo: 'https://example.invalid/logo.png',
  streamUrl: 'https://example.invalid/live.m3u8',
  epgId: 'fictional.epg',
  source: { id: 'fuente-ficticia', originalId: ' original  123 ' },
};

test('prepara canales ficticios para revisión sin confiar en estados ni permisos de la fuente', () => {
  const channel = createChannelForReview({
    ...fictionalChannel, id: ' canal-ficticio-1 ', source: { id: ' fuente-ficticia ', originalId: ' original  123 ' },
    status: 'active', playbackVerified: true, licenseVerified: true, redistributionAllowed: true,
    lastChecked: '2026-01-01T00:00:00.000Z', consecutiveFailures: 99,
  });
  assert.equal(channel.name, 'Canal ficticio');
  assert.equal(channel.id, 'canal-ficticio-1');
  assert.equal(channel.source.id, 'fuente-ficticia');
  assert.equal(channel.country, 'ES');
  assert.equal(channel.source.originalId, ' original  123 ');
  assert.equal(channel.streamUrl, fictionalChannel.streamUrl);
  assert.equal(channel.status, 'pending');
  assert.equal(channel.lastChecked, null);
  assert.equal(channel.consecutiveFailures, 0);
  assert.equal(channel.playbackVerified, false);
  assert.equal(hasPublicationRights(channel), false);
  assert.deepEqual(parseJsonChannel(JSON.parse(JSON.stringify(channel))), channel);
});

test('solo permite publicar cuando ambos permisos de un registro revisado están confirmados', () => {
  const channel = createChannelForReview(fictionalChannel);
  assert.equal(hasPublicationRights({ ...channel, licenseVerified: true }), false);
  assert.equal(hasPublicationRights({ ...channel, redistributionAllowed: true }), false);
  assert.equal(hasPublicationRights({ ...channel, licenseVerified: true, redistributionAllowed: true }), true);
});

test('rechaza canales JSON ficticios con estado, fechas, permisos o URL inválidos', () => {
  const channel = createChannelForReview(fictionalChannel);
  assert.throws(() => parseJsonChannel({ ...channel, status: 'unknown' }));
  assert.throws(() => parseJsonChannel({ ...channel, licenseVerified: 'true' }));
  assert.throws(() => parseJsonChannel({ ...channel, lastChecked: 'ayer' }));
  assert.throws(() => createChannelForReview({ ...fictionalChannel, country: 'XX' }));
  assert.throws(() => createChannelForReview({ ...fictionalChannel, streamUrl: 'https://user:password@example.invalid/a' }));
  assert.throws(() => createChannelForReview({ ...fictionalChannel, streamUrl: 'file:///video' }));
});

test('importa registros ficticios a revisión, detecta conflictos y no sobrescribe canales', () => {
  const first = { ...fictionalChannel, status: 'active', licenseVerified: true, redistributionAllowed: true };
  const duplicate = { ...fictionalChannel, id: 'otro-id' };
  const alternative = { ...fictionalChannel, id: 'alternativa', source: { id: 'otra-fuente', originalId: 'dos' }, streamUrl: 'https://example.invalid/alternative.m3u8' };
  let catalog = stageJsonChannels(emptyJsonCatalog(), JSON.stringify([first, duplicate, alternative]));
  assert.equal(catalog.channels.length, 0);
  assert.equal(catalog.review.length, 3);
  assert.equal(catalog.review[0].status, 'pending');
  assert.equal(catalog.review[0].licenseVerified, false);
  assert.ok(reviewConflicts(catalog, 0).some(match => match.reasons.includes('misma URL')));
  assert.ok(reviewConflicts(catalog, 0).some(match => match.reasons.includes('mismo ID original de fuente')));
  assert.ok(reviewConflicts(catalog, 0).some(match => match.reasons.includes('posible alternativa')));
  catalog = acceptReviewChannel(catalog, 0);
  catalog = stageJsonChannels(catalog, JSON.stringify([first]));
  assert.throws(() => acceptReviewChannel(catalog, 2), /ID ya existe/);
  assert.equal(catalog.channels.length, 1);
  assert.deepEqual(readJsonCatalog(JSON.stringify(catalog)), catalog);
  assert.throws(() => stageJsonChannels(catalog, JSON.stringify([{ ...first, streamUrl: 'file:///privado' }])));
  assert.equal(catalog.review.length, 3);
});

test('guarda comprobaciones simuladas sin convertir resultados inconclusos en inactivo', () => {
  let catalog = acceptReviewChannel(stageJsonChannels(emptyJsonCatalog(), JSON.stringify([fictionalChannel])), 0);
  catalog = recordJsonChannelCheck(catalog, 'canal-ficticio-1', { status: 'active', checkedAt: '2026-01-01T00:00:00.000Z', detail: 'Comprobación de prueba' });
  catalog = recordJsonChannelCheck(catalog, 'canal-ficticio-1', { status: 'unknown', checkedAt: '2026-01-02T00:00:00.000Z', detail: 'Resultado inconcluso de prueba' });
  assert.equal(catalog.channels[0].status, 'active');
  assert.equal(catalog.channels[0].lastChecked, '2026-01-02T00:00:00.000Z');
  assert.equal(catalog.channels[0].lastSuccessfulCheck, '2026-01-01T00:00:00.000Z');
  assert.equal(readJsonCatalog(JSON.stringify(catalog)).channels[0].status, 'active');
});

test('importa M3U ficticia conservando metadatos y detecta URLs normalizadas sin fusionar', () => {
  const m3u = '#EXTM3U\n#EXTINF:-1 tvg-id="origen.1" tvg-country="es" tvg-language="es" tvg-logo="https://example.invalid/logo.png" group-title="Noticias",Canal ficticio\nhttps://EXAMPLE.invalid:443/live.m3u8#prueba\n';
  let catalog = stageM3uChannels(emptyJsonCatalog(), m3u, 'fuente-ficticia');
  assert.equal(catalog.review[0].originalName, 'Canal ficticio');
  assert.equal(catalog.review[0].source.originalId, 'origen.1');
  assert.equal(catalog.review[0].metadata['tvg-country'], 'es');
  assert.equal(catalog.review[0].streamUrl, 'https://EXAMPLE.invalid:443/live.m3u8#prueba');
  catalog = stageJsonChannels(catalog, JSON.stringify([{ ...fictionalChannel, streamUrl: 'https://example.invalid/live.m3u8' }]));
  assert.ok(reviewConflicts(catalog, 0).some(item => item.reasons.includes('misma URL')));
  assert.equal(catalog.review.length, 2);
  catalog = stageJsonChannels(catalog, JSON.stringify([{ ...fictionalChannel, id: 'alternative-ficticia', name: 'CANAL FICTÍCIO HD', streamUrl: 'https://example.invalid/another' }]));
  assert.ok(reviewConflicts(catalog, 0).some(item => item.reasons.includes('posible alternativa')));
  assert.throws(() => stageM3uChannels(catalog, '#EXTM3U\n#EXTINF:-1,Inválido\nfile:///video', 'fuente-ficticia'), /incompletas/);
  assert.throws(() => stageM3uChannels(catalog, '#EXTM3U\n#EXTINF:-1,Inválido\nhttps://u:p@example.invalid/live', 'fuente-ficticia'), /URL/);
  assert.throws(() => stageM3uChannels(catalog, m3u, ''), /fuente/);
});

test('migra datos anteriores, conserva rechazados y permite editar y deshabilitar sin alterar URLs', () => {
  const legacy = createChannelForReview(fictionalChannel);
  const { lastPlayedAt, ...legacyRecord } = legacy;
  const catalogV1 = { version: 1, channels: [legacyRecord], review: [legacyRecord] };
  let catalog = readJsonCatalog(JSON.stringify(catalogV1));
  assert.equal(catalog.version, 2);
  assert.equal(catalog.channels[0].lastPlayedAt, null);
  catalog = rejectReviewChannel(catalog, 0);
  assert.equal(catalog.review.length, 0);
  assert.equal(readJsonCatalog(JSON.stringify(catalog)).rejected.length, 1);
  catalog = restoreRejectedChannel(catalog, 0);
  assert.equal(catalog.review.length, 1);
  const old = catalog.channels[0];
  catalog = editJsonChannel(catalog, old.id, { name: 'Editado', country: 'BR', category: 'Arte', language: 'pt', logo: null, enabled: false }, '2026-01-03T00:00:00.000Z');
  assert.equal(catalog.channels[0].streamUrl, fictionalChannel.streamUrl);
  assert.equal(catalog.channels[0].originalName, old.originalName);
  assert.equal(catalog.channels[0].enabled, false);
  assert.equal(catalog.channels[0].history.length, 1);
  assert.ok(channelConflicts(catalog, old.id).some(item => item.reasons.includes('misma URL')));
  assert.deepEqual(readJsonCatalog(JSON.stringify(catalog)), catalog);
  assert.throws(() => editJsonChannel(catalog, old.id, { name: 'Editado', country: null, category: null, language: null, logo: 'javascript:alert(1)', enabled: true }, '2026-01-03T00:00:00.000Z'));
});

test('los fallos de red simulados necesitan comprobaciones consecutivas antes de inactivar', () => {
  let catalog = acceptReviewChannel(stageJsonChannels(emptyJsonCatalog(), JSON.stringify([fictionalChannel])), 0);
  assert.equal(catalog.channels[0].enabled, true);
  catalog = recordJsonChannelCheck(catalog, 'canal-ficticio-1', { status: 'active', checkedAt: '2026-01-01T00:00:00.000Z', detail: 'Prueba' });
  catalog = recordJsonChannelCheck(catalog, 'canal-ficticio-1', { status: 'unknown', checkedAt: '2026-01-02T00:00:00.000Z', detail: 'Prueba', failureKind: 'unreachable' });
  assert.equal(catalog.channels[0].status, 'active');
  catalog = readJsonCatalog(JSON.stringify(catalog));
  catalog = recordJsonChannelCheck(catalog, 'canal-ficticio-1', { status: 'unknown', checkedAt: '2026-01-03T00:00:00.000Z', detail: 'Prueba', failureKind: 'unreachable' });
  assert.equal(catalog.channels[0].status, 'inactive');
  assert.equal(catalog.channels[0].consecutiveUnreachableChecks, 2);
});

test('TV incluye solo canales locales aprobados y habilitados sin alterar los datos ni duplicarlos al recargar', () => {
  let catalog = stageJsonChannels(emptyJsonCatalog(), JSON.stringify([
    fictionalChannel, { ...fictionalChannel, id: 'rechazado' }, { ...fictionalChannel, id: 'en-revision' },
  ]));
  assert.equal(localTvChannels(catalog).channels.length, 0);
  catalog = acceptReviewChannel(catalog, 0);
  catalog = rejectReviewChannel(catalog, 0);
  catalog = stageJsonChannels(catalog, JSON.stringify([fictionalChannel]));
  assert.throws(() => acceptReviewChannel(catalog, 1), /ID ya existe/);
  catalog = readJsonCatalog(JSON.stringify(catalog));
  const { channels, availability } = localTvChannels(catalog);
  assert.equal(channels.length, 1);
  assert.equal(channels[0].id, 'local:canal-ficticio-1');
  assert.equal(channels[0].url, fictionalChannel.streamUrl);
  assert.equal(channels[0].localChannel?.source.originalId, fictionalChannel.source.originalId);
  assert.equal(channels[0].localChannel?.licenseVerified, false);
  assert.equal(channels[0].language, 'es');
  assert.equal(countryGroup(channels[0]), 'ES');
  assert.equal(availability[channels[0].id].status, 'pending');
  const original = catalog.channels[0];
  catalog = editJsonChannel(catalog, original.id, { ...original, enabled: false }, '2026-01-03T00:00:00.000Z');
  assert.equal(localTvChannels(catalog).channels.length, 0);
  assert.equal(catalog.channels.length, 1);
  assert.equal(confirmJsonChannelPlayback(catalog, original.id, original.streamUrl, '2026-01-04T00:00:00.000Z'), catalog);
});

test('reimportar la misma M3U no permite duplicar un canal de la misma fuente', () => {
  const m3u = '#EXTM3U\n#EXTINF:-1 tvg-id="origen.1",Canal ficticio\nhttps://example.invalid/live.m3u8\n';
  let catalog = acceptReviewChannel(stageM3uChannels(emptyJsonCatalog(), m3u, 'fuente'), 0);
  catalog = stageM3uChannels(catalog, m3u, 'fuente');
  assert.throws(() => acceptReviewChannel(catalog, 0), /URL de esta fuente ya existe/);
  assert.equal(localTvChannels(catalog).channels.length, 1);
  catalog = stageJsonChannels(catalog, JSON.stringify([{ ...fictionalChannel, id: 'alternative', streamUrl: 'https://example.invalid/alternative.m3u8', source: { id: 'fuente', originalId: 'origen.1' } }]));
  catalog = acceptReviewChannel(catalog, 1);
  assert.equal(localTvChannels(catalog).channels.length, 2);
});

test('solo una reproducción confirmada actualiza el estado local sin fingir una comprobación', () => {
  let catalog = acceptReviewChannel(stageJsonChannels(emptyJsonCatalog(), JSON.stringify([fictionalChannel])), 0);
  const at = '2026-01-03T00:00:00.000Z';
  assert.equal(localTvChannels(catalog).availability['local:canal-ficticio-1'].status, 'pending');
  assert.equal(confirmJsonChannelPlayback(catalog, fictionalChannel.id, 'https://example.invalid/otro', at), catalog);
  catalog = confirmJsonChannelPlayback(catalog, fictionalChannel.id, fictionalChannel.streamUrl, at);
  assert.equal(catalog.channels[0].status, 'active');
  assert.equal(catalog.channels[0].lastPlayedAt, at);
  assert.equal(catalog.channels[0].lastChecked, null);
  assert.equal(catalog.channels[0].lastSuccessfulCheck, null);
  assert.equal(catalog.channels[0].playbackVerified, true);
  catalog = readJsonCatalog(JSON.stringify(catalog));
  assert.equal(localTvChannels(catalog).availability['local:canal-ficticio-1'].status, 'active');
  catalog = recordJsonChannelCheck(catalog, fictionalChannel.id, { status: 'inactive', checkedAt: '2026-01-02T00:00:00.000Z', detail: 'Prueba anterior' });
  assert.equal(catalog.channels[0].status, 'active');
});

test('clasifica países ISO, información internacional y metadatos ambiguos de forma exclusiva', () => {
  assert.equal(countryGroup({ countries: ['es', 'ES'] }), 'ES');
  assert.equal(countryGroup({ countries: ['UK', 'GB'] }), 'GB');
  assert.equal(countryGroup({ countries: ['ES', 'BR'] }), VARIED);
  assert.equal(countryGroup({ countries: ['ES'], countryTags: ['ES', 'BR'] }), VARIED);
  assert.equal(countryGroup({ countries: ['ES'], categories: ['Internacional'] }), VARIED);
  assert.equal(countryGroup({ countries: ['GO'] }), VARIED);
  assert.equal(countryGroup({ countries: ['EU'] }), VARIED);
  assert.equal(countryGroup({}), VARIED);
  assert.equal(countryName('ES'), 'España');
  assert.equal(countryFlag('ES'), '🇪🇸');
});

test('conserva todos los países originales al analizar y combinar canales', () => {
  const parsed = parseM3U(readFileSync('public/iptvlegal.m3u', 'utf8'));
  const multi = parsed.find(channel => channel.tvgId === 'AbuDhabiSports1.ae');
  assert.ok(multi);
  assert.deepEqual(multi.countryTags, ['ARAB', 'MAGHREB']);
  const merged = mergeChannels([[multi], [{ ...multi, countryTags: ['AE'] }]]);
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].countryTags, ['ARAB', 'MAGHREB', 'AE']);
  assert.equal(countryGroup(merged[0]), VARIED);
  assert.equal(merged[0].url, multi.url);
  const preserved = parseM3U(readFileSync('public/iptvlegal.m3u', 'utf8'), undefined, true)
    .find(channel => channel.tvgId === multi.tvgId);
  assert.equal(preserved?.countryTags, undefined);
  assert.equal(preserved?.m3uMetadata?.attributes['tvg-country'], 'ARAB;MAGHREB');
  const all = mergeChannels([parsed]);
  const counts = new Map<string, number>();
  for (const channel of all) {
    const group = countryGroup(channel);
    counts.set(group, (counts.get(group) || 0) + 1);
  }
  assert.equal([...counts.values()].reduce((sum, count) => sum + count, 0), all.length);
  assert.equal(new Set(all.map(channel => channel.id)).size, all.length);
});

test('registra las fuentes solicitadas sin habilitar las nuevas listas ni alterar las fuentes originales', () => {
  const expectedUrls = [
    'https://telechancho.github.io/telechancho-iptv/telechancho-infinity.m3u',
    ...['AR', 'BO', 'BR', 'CL', 'CO', 'EC', 'ES', 'MX', 'PY', 'PE', 'DO', 'VE', 'musica', 'religiosos', 'total']
      .map(code => `https://www.m3u.cl/lista/${code}.m3u`),
    'https://iptv-org.github.io/iptv/languages/spa.m3u',
    ...['tv', 'tv_mpd', 'radio', 'tvradio', 'tvradio_mpd'].map(name => `https://www.tdtchannels.com/lists/${name}.m3u8`),
    ...['dibujos-animados', 'studio-ghibli-latino', 'super-mario-bros-la-pelicula', 'animal-crossing', 'jefe-en-pañales']
      .map(name => `https://mametchikitty.github.io/Listas-IPTV/${name}.m3u`),
    'https://www.free-codecs.com/tv/movies.m3u',
    'http://gluvu.atspace.cc/Passion%20Wii%20Streaming',
    'http://gluvu.atspace.cc/Zona%20Kids',
  ];
  assert.equal(new Set(sourceRegistry.map(source => source.id)).size, sourceRegistry.length);
  const urls = sourceRegistry.map(source => source.url).filter(url => url !== null);
  assert.equal(new Set(urls).size, urls.length);
  for (const url of expectedUrls) {
    const source = sourceRegistry.find(entry => entry.url === url);
    assert.ok(source, `Falta ${url}`);
    assert.equal(source.enabledByDefault, false);
  }
  assert.deepEqual(tvSources.filter(source => source.enabledByDefault).map(source => source.id), ['original', 'international', 'spain', 'brazil', 'manual']);
  assert.equal(tvSources.length, 27);
  const freeCodecs = sourceRegistry.find(source => source.id === 'free-codecs');
  assert.equal(freeCodecs?.kind, 'vod');
  assert.equal(freeCodecs?.compatibility, 'sin verificar');
  assert.equal(sourceRegistry.find(source => source.id === 'tdt-radio')?.kind, 'radio');
  assert.equal(sourceRegistry.find(source => source.id === 'passion-wii')?.scope, 'special');
  assert.equal(sourceRegistry.find(source => source.id === 'cinema')?.url, null);
});

test('analiza la lista VOD sin asumir disponibilidad ni perder duplicados internos', async () => {
  const body = Buffer.from('#EXTM3U\n#EXTINF:-1 tvg-logo="https://example.com/p.jpg",Película\nhttps://example.com/a.mp4\n#EXTINF:-1,Otra\nhttps://example.com/a.mp4\n');
  const result = await inspectFreeCodecs(async () => ({ status: 200, body, url: 'https://www.free-codecs.com/tv/movies.m3u' }));
  assert.equal(result.total, 2);
  assert.equal(result.titled, 2);
  assert.equal(result.withPoster, 1);
  assert.equal(result.duplicateUrls, 1);
  assert.equal('availability' in result, false);
});

test('rechaza respuestas inaccesibles, inválidas, truncadas o parciales de la fuente', async () => {
  const response = { status: 200, body: Buffer.from('not a playlist'), url: 'https://www.free-codecs.com/tv/movies.m3u' };
  await assert.rejects(inspectFreeCodecs(async () => response), /M3U válida/);
  await assert.rejects(inspectFreeCodecs(async () => ({ ...response, status: 503 })), /HTTP 503/);
  await assert.rejects(inspectFreeCodecs(async () => ({ ...response, truncated: true })), /512 KiB/);
  await assert.rejects(inspectFreeCodecs(async () => ({ ...response, status: 206, headers: { 'content-range': 'bytes 0-13/100' } })), /lista parcial/);
});

test('la lista de destinos permitidos impide solicitudes a otros hosts o protocolos', async () => {
  const signal = AbortSignal.timeout(1000);
  await assert.rejects(getRemote('http://127.0.0.1/', signal, 16, undefined, 0, ['www.free-codecs.com']), /Destino no permitido/);
  await assert.rejects(getRemote('https://example.com/', signal, 16, undefined, 0, ['www.free-codecs.com']), /Destino no permitido/);
});

test('el modo local comprueba y reutiliza resultados sin Redis ni sesión', async () => {
  const savedUrl = process.env.UPSTASH_REDIS_REST_URL;
  const savedToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  try {
    let checks = 0;
    const options = {
      prefix: 'test:local:',
      notFound: 'No encontrado.',
      findUrl: async () => 'https://example.test/stream',
      check: async () => {
        checks++;
        return { status: 'unknown' as const, detail: 'Sin confirmar', checkedAt: new Date().toISOString() };
      },
    };
    const request = () => new Request('https://app.test/api/check', {
      method: 'POST', body: JSON.stringify({ id: 'a'.repeat(64) }),
    });
    assert.equal((await handleAvailability(request(), options)).status, 200);
    assert.equal((await handleAvailability(request(), options)).status, 200);
    assert.equal(checks, 1);
  } finally {
    if (savedUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = savedUrl;
    if (savedToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = savedToken;
  }
});

test('límites locales frenan solicitudes y comprobaciones duplicadas', () => {
  assert.equal(allowLocal('test-rate-limit', 2, 60_000), true);
  assert.equal(allowLocal('test-rate-limit', 2, 60_000), true);
  assert.equal(allowLocal('test-rate-limit', 2, 60_000), false);
  const release = acquireLocal('test-workers', 1, 'same');
  assert.ok(release);
  assert.equal(acquireLocal('test-workers', 1, 'other'), null);
  assert.equal(acquireLocal('test-workers-other', 1, 'same'), null);
  release();
  const next = acquireLocal('test-workers', 1, 'same');
  assert.ok(next);
  next();
});

test('interpreta atributos y comentarios intermedios sin perder el país de origen', () => {
  const parsed = parseM3U('#EXTM3U\n#EXTINF:-1 tvg-id="Canal.es@HD" group-title="News;Public",Canal, HD\n#EXTVLCOPT:test\nhttps://example.com/live.m3u8\n', 'ES');
  assert.equal(parsed[0].name, 'Canal, HD');
  assert.equal(parsed[0].tvgId, 'Canal.es@HD');
  assert.deepEqual(parsed[0].countries, ['ES']);
  assert.deepEqual(parsed[0].categories, ['News', 'Public']);
});

test('combina URL y tvg-id conservando alternativas y procedencia sin fusionar nombres parecidos', () => {
  const merged = mergeChannels([
    [{ name: 'Canál Uno', tvgId: 'Uno.es', url: 'https://example.com/a', countries: ['ES'], categories: ['Noticias'], sourceIds: ['original'] },
      { name: 'Otro', url: 'https://example.com/b', countries: ['BR'] }],
    [{ name: 'Uno distinto', tvgId: 'uno.es', url: 'https://example.com/c', countries: ['ES'], sourceIds: ['spain'] },
      { name: 'Otro', url: 'https://example.com/a', categories: ['General'], sourceIds: ['brazil'] },
      { name: 'Canal Uno', url: 'https://example.com/d', countries: ['BR'] }],
  ]);
  assert.equal(merged.length, 3);
  assert.equal(merged[0].url, 'https://example.com/a');
  assert.deepEqual(merged[0].countries, ['ES']);
  assert.deepEqual(merged[0].categories, ['Noticias', 'General']);
  assert.deepEqual(merged[0].alternatives.map(item => item.url), ['https://example.com/a', 'https://example.com/c']);
  assert.deepEqual(merged[0].alternatives[0].sourceIds, ['original', 'brazil']);
  assert.deepEqual(merged[0].alternatives[1].sourceIds, ['spain']);
});

test('incluye RTP Bolivia sin descartar otros flujos con el mismo nombre', async () => {
    const playlist = [
      '#EXTM3U',
      '#EXTINF:-1,Otro canal',
      'https://example.test/other.m3u8',
      '#EXTINF:-1,RTP Bolivia',
      'https://example.test/other-rtp.m3u8',
    ].join('\n');
    const catalog = await getCatalog(true, ['original', 'manual'], async () => playlist);
    assert.equal(catalog.channels[0].name, 'Otro canal');
    const matches = catalog.channels.filter(channel => channel.name === 'RTP Bolivia');
    assert.equal(matches.length, 2);
    assert.ok(matches.some(channel => channel.url === 'https://rtp.noxun.net/hls720/stream3.m3u8' && channel.sourceIds.includes('manual')));
    assert.ok(matches.some(channel => channel.url === 'https://example.test/other-rtp.m3u8' && channel.sourceIds.includes('original')));
    assert.equal((await getCatalog(false, [], async () => playlist)).channels.length, 0);
    assert.equal((await getCatalog(false, ['original'], async () => playlist)).channels.some(channel => channel.url === 'https://rtp.noxun.net/hls720/stream3.m3u8'), false);
});

test('descarga fuentes registradas con host restringido y rechaza listas parciales o inválidas', async () => {
  const body = Buffer.from('#EXTM3U\n#EXTINF:-1,Uno\nhttps://example.test/a\n');
  const response = { status: 200, body, url: 'https://www.m3u.cl/lista/AR.m3u' };
  assert.equal(await fetchRegisteredTvPlaylist('m3ucl-ar', async (url, _signal, limit, hosts) => {
    assert.equal(url, response.url);
    assert.deepEqual(hosts, ['www.m3u.cl', 'm3u.cl']);
    assert.equal(limit, 8 * 1024 * 1024);
    return response;
  }), body.toString());
  await assert.rejects(fetchRegisteredTvPlaylist('m3ucl-ar', async () => ({ ...response, status: 503 })), /HTTP 503/);
  await assert.rejects(fetchRegisteredTvPlaylist('m3ucl-ar', async () => ({ ...response, truncated: true })), /incompleta/);
  await assert.rejects(fetchRegisteredTvPlaylist('m3ucl-ar', async () => ({ ...response, status: 206, headers: { 'content-range': 'bytes 0-5/100' } })), /parcial/);
  await assert.rejects(fetchRegisteredTvPlaylist('m3ucl-ar', async () => ({ ...response, body: Buffer.from('invalida') })), /inválida/);
  await assert.rejects(fetchRegisteredTvPlaylist('manual'), /no disponible/);
});

test('actualiza fuentes individuales y masivas y conserva las demás ante un fallo', async () => {
    let fail = false;
    const fetchSource = async (id: string) => {
      if (fail && id === 'spain') throw new Error('DNS de prueba');
      return '#EXTM3U\n#EXTINF:-1,Canal\nhttps://example.test/stream.m3u8\n';
    };
    const single = await getCatalog(true, ['spain'], fetchSource);
    assert.equal(single.sourceStates.spain?.status, 'ok');
    assert.equal(single.sourceStates.spain?.count, 1);
    fail = true;
    const all = await getCatalog(true, ['spain', 'brazil'], fetchSource);
    assert.equal(all.sourceStates.spain?.status, 'error');
    assert.equal(all.sourceStates.brazil?.status, 'ok');
    assert.equal(all.channels.length, 1);
    assert.deepEqual(all.channels[0].sourceIds, ['spain', 'brazil']);
    assert.ok(all.warnings.some(warning => warning.includes('España')));
    assert.equal((await getCatalog(false, ['brazil'], fetchSource)).channels[0].sourceIds.includes('spain'), false);
});

test('una actualización espera la carga en curso y después vuelve a descargar las fuentes', async () => {
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const begun = new Promise<void>(resolve => { started = resolve; });
  const calls: string[] = [];
  const fetchSource = async (id: string) => {
    calls.push(id);
    if (id === 'international' && calls.filter(item => item === id).length === 1) {
      started();
      await gate;
    }
    return '#EXTM3U\n#EXTINF:-1,Canal\nhttps://example.test/stream.m3u8\n';
  };
  const first = getCatalog(false, ['international', 'brazil'], fetchSource);
  await begun;
  const refresh = getCatalog(true, ['international', 'brazil'], fetchSource);
  release();
  await Promise.all([first, refresh]);
  assert.equal(calls.filter(id => id === 'international').length, 2);
  assert.equal(calls.filter(id => id === 'brazil').length, 1);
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
  responses['https://example.com/master'].truncated = true;
  await assert.rejects(inspectHls('https://example.com/master', signal, get));
  responses['https://example.com/master'].truncated = false;
  responses['https://example.com/master'].body = Buffer.from('#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=AES-128,URI="key"\n#EXT-X-STREAM-INF:BANDWIDTH=100\nmedia\n');
  await assert.rejects(inspectHls('https://example.com/master', signal, get));
  responses['https://example.com/master'].body = Buffer.from('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nmedia\n');
  responses['https://example.com/media'].status = 206;
  responses['https://example.com/media'].headers = { 'content-range': 'bytes 0-10/100' };
  await assert.rejects(inspectHls('https://example.com/master', signal, get));
  const mediaLength = responses['https://example.com/media'].body.length;
  responses['https://example.com/media'].headers = { 'content-range': `bytes 0-${mediaLength - 1}/${mediaLength}` };
  assert.equal((await inspectHls('https://example.com/master', signal, get)).status, 'active');
  responses['https://example.com/media'].status = 200;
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

test('TV valida una cabecera multimedia directa y rechaza HTML aunque responda 200', async () => {
  const response: RemoteResponse = { status: 206, url: 'https://example.test/live', body: Buffer.from('ID3datos'), headers: { 'content-range': 'bytes 0-7/8' } };
  assert.equal((await inspectLive(response.url, AbortSignal.timeout(1000), async () => response)).status, 'active');
  response.headers = { 'content-range': 'bytes 8-15/16' };
  await assert.rejects(inspectLive(response.url, AbortSignal.timeout(1000), async () => response), /rango inicial/);
  response.headers = { 'content-type': 'text/html', 'content-range': 'bytes 0-7/8' };
  await assert.rejects(inspectLive(response.url, AbortSignal.timeout(1000), async () => response), /multimedia/);
  response.headers = { 'content-type': 'video/mp4', 'content-range': 'bytes 0-7/8' };
  response.body = Buffer.from('texto no multimedia');
  await assert.rejects(inspectLive(response.url, AbortSignal.timeout(1000), async () => response), /sin confirmar/);
});

test('el reintento de TV espera y conserva desconocido ante fallos temporales o Retry-After largo', async () => {
  let attempts = 0;
  const start = Date.now();
  const result = await runStreamCheck(async () => {
    attempts++;
    if (attempts === 1) throw new Error('DNS temporal');
    return { status: 'active', detail: 'Verificado' };
  }, { timeoutMs: 500, retryDelayMs: 20 });
  assert.equal(attempts, 2);
  assert.ok(Date.now() - start >= 15);
  assert.equal(result.status, 'active');
  assert.ok(result.durationMs !== undefined);
  attempts = 0;
  const removed = await runStreamCheck(async () => { attempts++; return { status: 'inactive', detail: 'HTTP 410' }; }, { timeoutMs: 500, retryDelayMs: 20 });
  assert.equal(removed.status, 'inactive');
  assert.equal(attempts, 2);
  assert.ok((removed.durationMs || 0) >= 15);
  attempts = 0;
  const limited = await runStreamCheck(signal => inspectLive('https://example.test/live', signal, async url => {
    attempts++;
    return { status: 429, url, body: Buffer.alloc(0), headers: { 'retry-after': '60' } };
  }), { timeoutMs: 500, retryDelayMs: 20 });
  assert.equal(attempts, 1);
  assert.equal(limited.status, 'unknown');
  assert.match(limited.detail, /Retry-After/);
});

test('el tiempo total de TV interrumpe una comprobación y no la marca inactiva', async () => {
  const result = await runStreamCheck(signal => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('abortado')), { once: true });
  }), { timeoutMs: 20, retryDelayMs: 5 });
  assert.equal(result.status, 'unknown');
  assert.match(result.detail, /agotado/);
});

test('conserva último éxito, fallos y resultados al restaurar estados de TV', () => {
  const active = { status: 'active' as const, checkedAt: '2026-01-01T00:00:00.000Z', detail: 'Accesible', durationMs: 12 };
  const failed = { status: 'unknown' as const, checkedAt: '2026-01-01T00:01:00.000Z', detail: 'DNS', durationMs: 5000 };
  const first = mergeTvResult(undefined, active);
  const next = mergeTvResult(first, failed);
  assert.equal(next.status, 'active');
  assert.equal(next.lastSuccessAt, active.checkedAt);
  assert.equal(next.consecutiveFailures, 1);
  assert.equal(next.lastError, 'DNS');
  assert.equal(mergeTvResult(next, failed), next);
  const id = 'a'.repeat(64);
  const stored = readTvAvailability(JSON.stringify({ version: 1, entries: { [id]: next } }));
  assert.deepEqual(stored[id], next);
  assert.equal(combineStoredTvAvailability(stored, {})[id].checkedAt, failed.checkedAt);
  const recovered = mergeTvResult(next, { ...active, checkedAt: '2026-01-01T00:02:00.000Z' });
  assert.equal(recovered.consecutiveFailures, 0);
  assert.equal(recovered.lastSuccessAt, recovered.checkedAt);
  assert.equal(recovered.lastError, 'DNS');
  assert.throws(() => readTvAvailability('{"version":1,"entries":{"broken":{}}}'), /inválido/);
});

test('migra resultados inconclusos a pendiente sin descartar su historial', () => {
  const id = 'a'.repeat(64);
  const checkedAt = '2026-01-02T00:00:00.000Z';
  const lastSuccessAt = '2026-01-01T00:00:00.000Z';
  const legacy = readTvAvailability(JSON.stringify({ version: 1, entries: {
    [id]: { status: 'unknown', checkedAt, lastSuccessAt, detail: 'DNS', lastError: 'DNS', consecutiveFailures: 1 },
  } }));
  assert.equal(legacy[id].status, 'pending');
  assert.equal(legacy[id].lastSuccessAt, lastSuccessAt);
  assert.equal(legacy[id].lastError, 'DNS');
  assert.equal(mergeTvResult(undefined, { status: 'unknown', checkedAt, detail: 'DNS' }).status, 'pending');
  const missingEvidence = readTvAvailability(JSON.stringify({ version: 2, entries: {
    [id]: { status: 'active', detail: 'Sin fecha de comprobación o reproducción' },
  } }));
  assert.equal(missingEvidence[id].status, 'pending');
});

test('reproducción confirmada conserva verificación e historial y sobrevive a la recarga', () => {
  const id = 'b'.repeat(64);
  const checkAt = '2026-01-01T00:00:00.000Z';
  const playedAt = '2026-01-01T00:01:00.000Z';
  const checked = mergeTvResult(undefined, { status: 'unknown', checkedAt: checkAt, detail: 'HTTP 403' });
  const played = confirmTvPlayback(checked, playedAt);
  assert.equal(played.status, 'active');
  assert.equal(played.lastPlayedAt, playedAt);
  assert.equal(played.checkedAt, checkAt);
  assert.equal(played.lastSuccessAt, undefined);
  assert.equal(played.lastError, 'HTTP 403');
  const restored = readTvAvailability(JSON.stringify({ version: 2, entries: { [id]: played } }));
  assert.equal(restored[id].status, 'active');
  assert.equal(restored[id].lastPlayedAt, playedAt);
  assert.equal(combineStoredTvAvailability(restored, { [id]: checked })[id].status, 'active');
  assert.equal(combineStoredTvAvailability({ [id]: checked }, restored)[id].status, 'active');
  const otherTab = mergeTvResult(undefined, { status: 'active', checkedAt: '2026-01-01T00:02:00.000Z', detail: 'Verificado' });
  assert.equal(combineStoredTvAvailability(restored, { [id]: otherTab })[id].lastError, 'HTTP 403');
  assert.equal(mergeTvResult(played, { status: 'inactive', checkedAt: checkAt, detail: 'HTTP 410' }).status, 'active');
});

test('solo fallos de conexión repetidos y reintentados hacen inactivo un canal', async () => {
  const unreachable = Object.assign(new Error('Conexión rechazada'), { code: 'ECONNREFUSED' });
  let attempts = 0;
  const first = await runStreamCheck(async () => { attempts++; throw unreachable; }, { timeoutMs: 200, retryDelayMs: 1 });
  assert.equal(attempts, 2);
  assert.equal(first.failureKind, 'unreachable');
  const active = mergeTvResult(undefined, { status: 'active', detail: 'Verificado', checkedAt: '2025-01-01T00:00:00.000Z' });
  const temporary = mergeTvResult(active, { ...first, checkedAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(temporary.status, 'active');
  const failed = mergeTvResult(temporary, { ...first, checkedAt: '2026-01-01T00:01:00.000Z' });
  assert.equal(failed.status, 'inactive');
  assert.equal(failed.lastError, 'Conexión rechazada');
  assert.equal(confirmTvPlayback(failed, '2026-01-01T00:02:00.000Z').status, 'active');
  const limited = mergeTvResult(temporary, { status: 'unknown', detail: 'HTTP 429', checkedAt: '2026-01-01T00:01:00.000Z' });
  assert.equal(limited.status, 'active');
  assert.equal(limited.consecutiveUnreachableChecks, 0);
});
