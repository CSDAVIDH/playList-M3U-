import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { GET as catalogRoute } from '../app/api/catalog/route';
import { readFinalCatalog } from '../src/backend/services/finalCatalog';
import { finalChannel } from '../src/modules/catalog/finalStation';
import { classifyCountry } from '../src/modules/catalog/geography';
import { combineStoredTvAvailability, confirmTvPlayback, mergeTvResult, readTvAvailability } from '../src/modules/tv/tvAvailability';
import { countryFlag, countryName, geographicGroup, OTHER, UNIDENTIFIED } from '../src/modules/tv/tvCountries';
import { playbackType } from '../src/shared/playbackFormat';

test('el catálogo público sirve solo las listas definitivas, sin procedencias', async () => {
  const response = await catalogRoute();
  assert.equal(response.status, 200);
  const body = await response.json() as Array<Record<string, unknown>>;
  assert.equal(body.length, 6407);
  assert.equal(new Set(body.map(station => station.id)).size, 6407);
  assert.ok(body.every(station => Object.keys(station).sort().join(',') ===
    'category,country,countryCode,id,language,list,logo,name,streamUrl,tvgId,type'));
});

test('las listas definitivas llegan completas, separadas y con sus URLs originales', () => {
  const { stations } = readFinalCatalog();
  for (const [list, file, count] of [['tv', 'TV', 4748], ['tv247', 'TV_24_7', 581], ['radio', 'RADIO', 1078]] as const) {
    const records = JSON.parse(readFileSync(`data/delivery/final/${file}.json`, 'utf8')) as { id: string; url: string; display: { name: string } }[];
    assert.equal(records.length, count);
    assert.deepEqual(stations.filter(station => station.list === list).map(finalChannel)
      .map(channel => [channel.id, channel.name, channel.url]),
    records.map(record => [record.id, record.display.name, record.url]));
  }
});

test('la clasificación geográfica usa evidencia explícita sin deducir por palabras sueltas', () => {
  const classify = (evidence: Partial<Parameters<typeof classifyCountry>[0]>) =>
    classifyCountry({ countries: [], identifiers: [], names: [], groups: [], sources: [], ...evidence });
  assert.equal(classify({ countries: ['AR'], identifiers: ['Canal.cl@SD'] }), 'AR');
  assert.equal(classify({ identifiers: ['Canal.uk@SD'] }), 'GB');
  assert.equal(classify({ identifiers: ['La40.TV'], names: ['La 40'] }), null);
  assert.equal(classify({ names: ['ARTV | Portugal'], groups: ['Brasil: Geral'] }), 'PT');
  assert.equal(classify({ names: ['TV GRANADA'], sources: ['tdt-tv'] }), null);
  assert.equal(classify({ names: ['Reuters Now'] }), 'GB');
  assert.equal(classify({ names: ['Radio Francia Internacional'] }), 'FR');
  assert.equal(classify({ names: ['Noticias en español'], groups: ['News'] }), null);
  assert.deepEqual(['CL', 'PR', 'ES', null].map(geographicGroup), ['CL', 'PR', OTHER, UNIDENTIFIED]);
  assert.equal(countryName('ES'), 'España');
  assert.equal(countryFlag('ES'), '🇪🇸');
});

test('cada sección reparte todos sus registros entre países, otros y no identificado', () => {
  const { stations } = readFinalCatalog();
  for (const [list, total, unidentified] of [['tv', 4748, 27], ['tv247', 581, 0], ['radio', 1078, 10]] as const) {
    const groups = stations.filter(station => station.list === list).map(station => geographicGroup(station.countryCode));
    assert.equal(groups.length, total);
    assert.equal(groups.filter(group => group === UNIDENTIFIED).length, unidentified);
  }
});

test('elige el formato de reproducción sin adivinar URLs ambiguas', () => {
  assert.equal(playbackType({ url: 'https://example.test/live.M3U8?token=redacted' }), 'hls');
  assert.equal(playbackType({ url: 'https://example.invalid/radio.wav' }), 'file');
  assert.equal(playbackType({ url: 'https://example.test/movie.mov?format=m3u8' }), 'file');
  assert.equal(playbackType({ url: 'https://example.invalid/directo' }), 'unknown');
});

test('conserva último éxito, fallos y resultados al restaurar estados', () => {
  const active = { status: 'active' as const, checkedAt: '2026-01-01T00:00:00.000Z', detail: 'Accesible', durationMs: 12 };
  const failed = { status: 'unknown' as const, checkedAt: '2026-01-01T00:01:00.000Z', detail: 'DNS', durationMs: 5000 };
  const next = mergeTvResult(mergeTvResult(undefined, active), failed);
  assert.equal(next.status, 'active');
  assert.equal(next.lastSuccessAt, active.checkedAt);
  assert.equal(next.consecutiveFailures, 1);
  assert.equal(next.lastError, 'DNS');
  assert.equal(mergeTvResult(next, failed), next);
  const id = 'a'.repeat(64);
  const stored = readTvAvailability(JSON.stringify({ version: 1, entries: { [id]: next } }));
  assert.deepEqual(stored[id], next);
  assert.equal(combineStoredTvAvailability(stored, {})[id].checkedAt, failed.checkedAt);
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
  const missingEvidence = readTvAvailability(JSON.stringify({ version: 2, entries: {
    [id]: { status: 'active', detail: 'Sin fecha de comprobación o reproducción' },
  } }));
  assert.equal(missingEvidence[id].status, 'pending');
});

test('la reproducción confirmada activa el canal y sobrevive a la recarga', () => {
  const id = 'b'.repeat(64);
  const checked = mergeTvResult(undefined, { status: 'unknown', checkedAt: '2026-01-01T00:00:00.000Z', detail: 'HTTP 403' });
  assert.equal(checked.status, 'pending');
  const played = confirmTvPlayback(checked, '2026-01-01T00:01:00.000Z');
  assert.equal(played.status, 'active');
  assert.equal(played.lastError, 'HTTP 403');
  const restored = readTvAvailability(JSON.stringify({ version: 2, entries: { [id]: played } }));
  assert.equal(restored[id].status, 'active');
  assert.equal(combineStoredTvAvailability(restored, { [id]: checked })[id].status, 'active');
  assert.equal(combineStoredTvAvailability({ [id]: checked }, restored)[id].status, 'active');
});

test('los estados inactivos guardados siguen vigentes y un error aislado no inactiva', () => {
  const unreachable = { status: 'unknown' as const, failureKind: 'unreachable' as const, detail: 'Conexión rechazada' };
  const once = mergeTvResult(undefined, { ...unreachable, checkedAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(once.status, 'pending');
  const twice = mergeTvResult(once, { ...unreachable, checkedAt: '2026-01-01T00:01:00.000Z' });
  assert.equal(twice.status, 'inactive');
  const id = 'c'.repeat(64);
  assert.equal(readTvAvailability(JSON.stringify({ version: 2, entries: { [id]: twice } }))[id].status, 'inactive');
  assert.equal(confirmTvPlayback(twice, '2026-01-01T00:02:00.000Z').status, 'active');
});
