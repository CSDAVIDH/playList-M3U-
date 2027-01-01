const { strict: assert } = require('node:assert');
const { test } = require('node:test');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { classify, prepareMatches, run } = require('../scripts/classify-source-staging.cjs');

test('clasifica atributo explícito y grupo, sin inferir por nombre o extensión', () => {
  assert.deepEqual(classify({ attributes: { radio: 'true' } }, []),
    { mediaType: 'radio', confidence: 'high', reason: 'explicit_attribute' });
  assert.equal(classify({ group: 'Radio_Andalucía' }, []).mediaType, 'radio');
  assert.equal(classify({ group: 'TV España' }, []).mediaType, 'tv');
  assert.equal(classify({ name: 'Radio Ejemplo', url: 'https://example.invalid/a.mp3' }, []).mediaType, 'undetermined');
  assert.equal(classify({ url: 'https://example.invalid/a.m3u8' }, []).mediaType, 'undetermined');
});

test('los indicadores contradictorios y las URLs compartidas no fuerzan identidad', () => {
  assert.equal(classify({ attributes: { radio: 'true' }, group: 'TV' }, []).reason, 'conflicting_type_evidence');
  assert.equal(classify({ group: 'TV y radio' }, []).mediaType, 'undetermined');
  const shared = [{ kind: 'tv', urlMatch: true, idMatch: true }, { kind: 'radio', urlMatch: true, idMatch: false }];
  assert.equal(classify({}, shared).mediaType, 'undetermined');
  assert.equal(classify({}, [shared[0]]).reason, 'unique_catalog_url_and_id');
});

test('conserva coincidencias por identificador y detecta conflictos de URL', () => {
  const record = { kind: 'tv', ordinal: 1, externalId: 'canal.cl' };
  const match = prepareMatches({ normalized_url: 'https://example.invalid/a', tvg_id: 'otro.cl' },
    { urls: new Map([['https://example.invalid/a', [record]]]), ids: new Map() });
  assert.equal(match[0].urlMatch, true);
  assert.equal(match[0].idConflict, true);
  assert.equal(match[0].idMatch, false);
});

test('reanuda lotes confirmados, evita duplicados y rechaza cambios del insumo', () => {
  const directory = mkdtempSync(join(tmpdir(), 'm3ua-classification-test-'));
  const file = join(directory, 'staging.sqlite');
  try {
    writeFileSync(file, '', { mode: 0o600 });
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE audit_metadata(key TEXT PRIMARY KEY,value TEXT);
      INSERT INTO audit_metadata VALUES ('format','m3ua-source-snapshots-v1');
      CREATE TABLE entries(source_id TEXT,ordinal INTEGER,name TEXT,normalized_url TEXT,tvg_id TEXT,
        country TEXT,group_name TEXT,metadata TEXT,PRIMARY KEY(source_id,ordinal));
      CREATE TABLE snapshots(source_id TEXT PRIMARY KEY,body BLOB);
      INSERT INTO snapshots VALUES ('source',NULL);
      CREATE TABLE catalog_records(kind TEXT,ordinal INTEGER,payload TEXT,PRIMARY KEY(kind,ordinal));
      CREATE TABLE catalog_urls(kind TEXT,ordinal INTEGER,url_ordinal INTEGER,normalized_url TEXT);
    `);
    const insert = db.prepare('INSERT INTO entries VALUES (?,?,?,?,?,?,?,?)');
    db.exec('BEGIN');
    for (let i = 0; i < 501; i++) insert.run('source', i, 'Emisora', `https://example.invalid/${i}`,
      null, null, null, '{"attributes":{"radio":"true"}}');
    db.exec('COMMIT');
    db.close();
    assert.throws(() => run(file, () => { throw new Error('interrupción sintética'); }), /interrupción sintética/);
    const halfway = new DatabaseSync(file);
    assert.equal(halfway.prepare('SELECT count(*) n FROM phase52_classifications').get().n, 500);
    halfway.close();
    run(file);
    run(file);
    const finished = new DatabaseSync(file);
    assert.equal(finished.prepare('SELECT count(*) n FROM phase52_classifications').get().n, 501);
    assert.equal(finished.prepare('SELECT count(*) n FROM phase52_classifications WHERE activity_checked_at IS NOT NULL').get().n, 0);
    finished.prepare("UPDATE entries SET name='changed' WHERE ordinal=0").run();
    finished.close();
    assert.throws(() => run(file), /entradas cambiaron/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
