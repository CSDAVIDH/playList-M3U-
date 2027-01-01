import { strict as assert } from 'node:assert';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { admissibleTarget, capture, initialize, normalizeUrl, sourceInventory, validPlaylist } from '../scripts/audit-source-snapshots';
import { inspectAddress } from '../scripts/audit-streams';
import { checkStagingEntry, readStaging, readStagingAlternatives, refreshStagingSource } from '../src/backend/services/stagingInventory';
import { classifySourceEntry, readRecoveredEntries, recoveredPublicStations, safePublicStream } from '../src/backend/services/recoveredCatalog';
import type { RemoteResponse } from '../src/backend/integrations/remote';

test('incluye fuentes deshabilitadas, mixtas y proporcionadas sin VOD', () => {
  const inventory = sourceInventory();
  assert.equal(new Set(inventory.map(source => source.id)).size, inventory.length);
  assert.ok(inventory.some(source => source.id === 'tdt-tvradio' && !source.enabled));
  assert.ok(inventory.some(source => source.id === 'provided-latam'));
  assert.ok(!inventory.some(source => source.kind === 'vod'));
});

test('preserva parámetros al comparar y aplaza destinos con parámetros o credenciales', () => {
  assert.equal(normalizeUrl('https://example.invalid/a?x=1#fragment'), 'https://example.invalid/a?x=1');
  assert.notEqual(normalizeUrl('https://example.invalid/a?x=1'), normalizeUrl('https://example.invalid/a?x=2'));
  assert.equal(admissibleTarget('https://example.invalid/a?x=1'), false);
  assert.equal(admissibleTarget('https://user:pass@example.invalid/a'), false);
  assert.equal(admissibleTarget('https://example.invalid/live/user/pass/123'), false);
  assert.equal(admissibleTarget('https://example.invalid/token/secret/live.m3u8'), false);
  assert.equal(admissibleTarget('https://example.invalid/a'), true);
});

test('acepta solo listas completas y no confunde manifiestos HLS', () => {
  const list = Buffer.from('#EXTM3U\n#EXTINF:-1,Test\nhttps://example.invalid/a\n');
  assert.ok(validPlaylist(200, list, false, undefined));
  assert.ok(validPlaylist(206, list, false, `bytes 0-${list.length - 1}/${list.length}`));
  assert.equal(validPlaylist(206, list, false, 'bytes 0-5/100'), null);
  assert.equal(validPlaylist(200, list, true, undefined), null);
  assert.equal(validPlaylist(200, Buffer.from('#EXTM3U\n#EXT-X-TARGETDURATION:5\n'), false, undefined), null);
});

test('clasifica solo con señales de la fuente y no publica destinos privados', () => {
  assert.equal(classifySourceEntry('tdt-tv', null, {}), 'tv');
  assert.equal(classifySourceEntry('tdt-radio', null, { radio: 'true' }), 'radio');
  assert.equal(classifySourceEntry('tdt-tv', null, { radio: 'true' }), 'undetermined');
  assert.equal(classifySourceEntry('original', null, {}), 'undetermined');
  assert.equal(safePublicStream('https://example.invalid/live'), true);
  for (const url of ['http://127.0.0.1/stream', 'https://server.local/live',
    'https://example.invalid/live?token=redacted', 'https://example.invalid/live/user/pass/123']) {
    assert.equal(safePublicStream(url), false);
  }
});

test('distingue acceso técnico de reproducción y aplaza parámetros', async () => {
  let requests = 0;
  const get = async (target: string): Promise<RemoteResponse> => {
    requests++;
    return { status: 200, url: target, body: Buffer.from('ID3abc'), headers: { 'content-type': 'audio/mpeg' } };
  };
  const media = await inspectAddress('https://example.invalid/audio', get);
  assert.equal(media.accessible, true);
  assert.equal(media.formatIdentified, true);
  assert.equal(media.manifestValid, false);
  assert.equal(media.segmentAccessible, false);
  const deferred = await inspectAddress('https://example.invalid/audio?token=redacted', get);
  assert.equal(deferred.error, 'target_deferred');
  assert.equal(requests, 1);
});

test('no confunde un fallo HTTP o un HLS cifrado con reproducción', async () => {
  const denied = await inspectAddress('https://example.invalid/live', async target => ({
    status: 403, url: target, body: Buffer.alloc(0),
  }));
  assert.equal(denied.accessible, false);
  assert.equal(denied.error, 'http_403');
  const encrypted = Buffer.from('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXTINF:4,\nsegment.ts\n');
  const hls = await inspectAddress('https://example.invalid/live', async target => ({
    status: 200, url: target, body: encrypted,
  }));
  assert.equal(hls.error, 'encrypted_deferred');
  assert.equal(hls.manifestValid, false);
  assert.equal(hls.segmentAccessible, false);
});

test('registra manifiesto y segmento HLS sin afirmar reproducción', async () => {
  const manifest = Buffer.from('#EXTM3U\n#EXTINF:4,\nsegment.ts\n');
  const result = await inspectAddress('https://example.invalid/live', async target => ({
    status: 200, url: target, body: target.endsWith('segment.ts') ? Buffer.from('ID3abc') : manifest,
  }));
  assert.equal(result.outcome, 'technical_media');
  assert.equal(result.manifestValid, true);
  assert.equal(result.segmentAccessible, true);
  assert.equal(result.requests.length, 2);
});

test('las consultas repetidas conservan capturas y clasificación original incluso ante errores', async () => {
  const db = new DatabaseSync(':memory:');
  const history = new DatabaseSync(':memory:');
  try {
    initialize(db);
    history.exec('CREATE TABLE sources (id TEXT PRIMARY KEY, content_hash TEXT)');
    const source = { id: 'test', name: 'Test', url: 'https://example.invalid/list.m3u',
      kind: 'tv', scope: 'live', enabled: true };
    db.prepare('INSERT INTO sources VALUES (?,?,?,?,?,?,?)')
      .run(source.id, source.name, source.url, source.kind, source.scope, 1, null);
    let response: RemoteResponse = { status: 200, url: source.url,
      body: Buffer.from('#EXTM3U\n#EXTINF:-1 tvg-id="first",Primero\nhttps://example.invalid/first\n') };
    const get = async () => response;
    await capture(db, history, source, new Set(), false, false, get);
    db.exec(`CREATE TABLE phase52_classifications (source_id TEXT, ordinal INTEGER, media_type TEXT,
      FOREIGN KEY(source_id,ordinal) REFERENCES entries(source_id,ordinal));
      INSERT INTO phase52_classifications VALUES ('test',0,'tv')`);
    const original = db.prepare('SELECT * FROM snapshots').get();
    response = { status: 200, url: source.url,
      body: Buffer.from('#EXTM3U\n#EXTINF:-1 tvg-id="second",Segundo\nhttps://example.invalid/second\n') };
    await capture(db, history, source, new Set(), false, true, get);
    await new Promise(resolve => setTimeout(resolve, 2));
    response = { status: 503, url: source.url, body: Buffer.alloc(0) };
    await capture(db, history, source, new Set(), false, true, get);
    assert.deepEqual(db.prepare('SELECT * FROM snapshots').get(), original);
    assert.equal(db.prepare('SELECT name FROM entries').get()?.name, 'Primero');
    assert.equal(db.prepare('SELECT media_type FROM phase52_classifications').get()?.media_type, 'tv');
    assert.equal(db.prepare('SELECT name FROM snapshot_attempt_entries').get()?.name, 'Segundo');
    assert.equal(db.prepare('SELECT count(*) AS n FROM snapshot_attempts').get()?.n, 2);
    assert.equal(db.prepare("SELECT count(*) AS n FROM snapshot_attempts WHERE outcome='http_error'").get()?.n, 1);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    history.close();
    db.close();
  }
});

test('el inventario privado filtra apariciones y conserva intentos inconclusos sin activar', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'm3ua-staging-test-'));
  const path = join(directory, 'audit.sqlite');
  const previous = process.env.M3UA_SOURCE_STAGING_FILE;
  const db = new DatabaseSync(path);
  const history = new DatabaseSync(':memory:');
  try {
    chmodSync(path, 0o600);
    initialize(db);
    history.exec('CREATE TABLE sources (id TEXT PRIMARY KEY, content_hash TEXT)');
    db.exec(`CREATE TABLE phase52_classifications (
      classifier_version TEXT, source_id TEXT, source_entry_id INTEGER, media_type TEXT,
      classification_confidence TEXT, activity_status TEXT);
      INSERT INTO sources VALUES ('test','Prueba',NULL,'tv','live',1,NULL)`);
    const source = { id: 'test', name: 'Prueba', url: 'https://example.invalid/list',
      kind: 'tv', scope: 'live', enabled: true };
    const body = Buffer.from('#EXTM3U\n' +
      '#EXTINF:-1 tvg-id="same" type="tv" tvg-country="CL",TV uno\nhttps://example.invalid/stream?private=1\n' +
      '#EXTINF:-1 radio="true" tvg-country="ES",Radio uno\nhttps://example.invalid/radio\n' +
      '#EXTINF:-1,Desconocido\nhttps://example.invalid/other\n' +
      '#EXTINF:-1 tvg-id="same" type="tv",TV alterna\nhttps://example.invalid/alternate\n' +
      '#EXTINF:-1 tvg-id="same" type="tv",TV sin fusionar\nhttps://example.invalid/another\n');
    await capture(db, history, source, new Set(), false, false, async target => ({ status: 200, url: target, body }));
    db.exec(`
      INSERT INTO phase52_classifications VALUES
        ('phase52-v1','test',0,'tv','high','pending'),
        ('phase52-v1','test',1,'radio','high','active'),
        ('phase52-v1','test',2,'undetermined','low','pending')`);
    process.env.M3UA_SOURCE_STAGING_FILE = path;
    assert.equal(readStaging(new URLSearchParams()).total, 5);
    assert.equal(readStaging(new URLSearchParams({ type: 'radio', status: 'active' })).total, 0);
    assert.equal(readStaging(new URLSearchParams({ type: 'radio', status: 'pending' })).total, 1);
    assert.equal(readStaging(new URLSearchParams({ type: 'tv', status: 'active' })).total, 0);
    assert.equal(readStaging(new URLSearchParams({ country: 'CL', search: 'TV' })).entries[0].name, 'TV uno');
    assert.deepEqual(readStagingAlternatives('test', 0), ['https://example.invalid/alternate', 'https://example.invalid/another']);
    const publicStations = recoveredPublicStations(readRecoveredEntries());
    assert.equal(publicStations.filter(station => station.type === 'tv').length, 2);
    assert.ok(publicStations.every(station => !station.streamUrl.includes('?')));
    assert.equal((await checkStagingEntry('test', 0)).outcome, 'deferred');
    assert.equal((await checkStagingEntry('test', 0)).outcome, 'deferred');
    assert.equal(db.prepare('SELECT count(*) AS n FROM phase62_stream_attempts').get()?.n, 2);
    assert.equal(db.prepare("SELECT activity_status FROM phase52_classifications WHERE source_entry_id=0").get()?.activity_status, 'pending');
    await assert.rejects(checkStagingEntry('test', 2));
    await assert.rejects(refreshStagingSource('../../unknown'));
    const update = Buffer.from('#EXTM3U\n#EXTINF:-1 radio="true",Nueva radio\nhttps://example.invalid/new-radio\n');
    await capture(db, history, source, new Set(), false, true, async target => ({ status: 200, url: target, body: update }));
    const refreshed = readRecoveredEntries();
    assert.equal(refreshed.length, 1);
    assert.equal(refreshed[0].name, 'Nueva radio');
    assert.ok(refreshed[0].snapshot);
    assert.equal(db.prepare('SELECT count(*) AS n FROM entries').get()?.n, 5);
  } finally {
    history.close();
    db.close();
    if (previous === undefined) delete process.env.M3UA_SOURCE_STAGING_FILE;
    else process.env.M3UA_SOURCE_STAGING_FILE = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});
