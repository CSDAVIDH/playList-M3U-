const { strict: assert } = require('node:assert');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { classifyEntry } = require('../scripts/classify-iptv-audit.cjs');

test('clasifica indicios combinados sin confundir radio, TV y VOD', () => {
  assert.equal(classifyEntry({ name: 'Cadena Uno', tvg_id: 'cadena.radio', group_name: 'Radio_Local' }).type, 'radio');
  assert.equal(classifyEntry({ name: 'Canal TV', tvg_id: 'canal.es', group_name: 'TV' }).type, 'tv');
  assert.equal(classifyEntry({ name: 'Una serie S01E02', group_name: 'VOD' }).type, 'unsupported');
  assert.equal(classifyEntry({ name: 'Canal de cine', group_name: 'Movies' }).type, 'pending');
  assert.equal(classifyEntry({ name: 'Radio Canal', tvg_id: 'cadena.radio', group_name: 'News' }).type, 'pending');
  assert.equal(classifyEntry({ name: 'Radio Canal TV', tvg_id: 'cadena.radio', group_name: 'Radio_Local' }).type, 'pending');
  assert.equal(classifyEntry({ name: 'Canal desconocido' }).type, 'pending');
});

let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (error) {
  if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE' && error.code !== 'MODULE_NOT_FOUND') throw error;
}

test('guarda lotes reanudables y conserva conflictos y evidencia previa', { skip: !DatabaseSync }, () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'm3ua-audit-test-'));
  const file = path.join(directory, 'audit.sqlite');
  try {
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE occurrences (
      source_id TEXT, ordinal INTEGER, url_hash TEXT, name TEXT, tvg_id TEXT, group_name TEXT,
      PRIMARY KEY(source_id,ordinal)
    );
    CREATE TABLE stream_checks (url_hash TEXT PRIMARY KEY, result TEXT);
    INSERT INTO stream_checks VALUES ('old','verified');
    INSERT INTO occurrences VALUES
      ('a',1,'radio','Cadena Uno','cadena.radio','Radio_Local'),
      ('b',1,'radio','Cadena Uno',NULL,NULL),
      ('a',2,'conflict','Cadena Uno','cadena.radio','Radio_Local'),
      ('b',2,'conflict','Cadena TV',NULL,NULL),
      ('a',3,'tv','Canal TV','canal.es','TV'),
      ('a',4,'unknown','Desconocido',NULL,NULL),
      ('a',5,'episode','Serie S01E02',NULL,'VOD');`);
    const run = () => spawnSync(process.execPath, [path.join(__dirname, '../scripts/classify-iptv-audit.cjs'), file], {
      encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' },
    });
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    const types = Object.fromEntries(db.prepare('SELECT url_hash,content_type FROM audit_url_classifications_v1').all()
      .map(row => [row.url_hash, row.content_type]));
    assert.deepEqual(types, { conflict: 'pending', episode: 'unsupported', radio: 'radio', tv: 'tv', unknown: 'pending' });
    db.prepare("UPDATE content_classifications SET classified_at='preserved' WHERE source_id='a' AND ordinal=1").run();
    db.prepare("DELETE FROM content_classifications WHERE source_id='a' AND ordinal=4").run();
    const resumed = run();
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM content_classifications').get().n, 7);
    assert.equal(db.prepare("SELECT classified_at FROM content_classifications WHERE source_id='a' AND ordinal=1").get().classified_at, 'preserved');
    assert.equal(db.prepare("SELECT result FROM stream_checks WHERE url_hash='old'").get().result, 'verified');
    db.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
