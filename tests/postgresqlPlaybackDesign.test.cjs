const { strict: assert } = require('node:assert');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const contract = JSON.parse(readFileSync(path.join(process.cwd(), 'docs/postgresql-playback-contract.json'), 'utf8'));
const definitions = contract.tables;
const present = value => value !== null && value !== undefined;
const sameColumns = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function matches(row, alternative) {
  return (alternative.null || []).every(column => !present(row[column])) &&
    (alternative.notNull || []).every(column => present(row[column])) &&
    Object.entries(alternative.equals || {}).every(([column, value]) => row[column] === value) &&
    (alternative.same || []).every(([left, right]) =>
      present(row[left]) && present(row[right]) && row[left] === row[right]);
}

function newModel() {
  const rows = Object.fromEntries(Object.keys(definitions).map(name => [name, []]));
  return {
    insert(table, row) {
      const def = definitions[table];
      assert.ok(def, `Tabla desconocida: ${table}`);
      for (const column of def.required || []) {
        assert.ok(present(row[column]), `${table}.${column}: NOT NULL`);
      }
      for (const column of def.positiveIntegers || []) {
        assert.ok(Number.isInteger(row[column]) && row[column] > 0, `${table}.${column}: CHECK`);
      }
      for (const check of def.checks || []) {
        assert.ok(check.any.some(alternative => matches(row, alternative)), `${table}.${check.name}: CHECK`);
      }
      for (const columns of def.unique || []) {
        if (columns.some(column => !present(row[column]))) continue;
        assert.ok(!rows[table].some(existing => columns.every(column => existing[column] === row[column])),
          `${table}: UNIQUE (${columns.join(',')})`);
      }
      for (const fk of def.foreignKeys || []) {
        if (fk.columns.some(column => !present(row[column]))) continue;
        assert.ok(rows[fk.table].some(parent => fk.columns.every((column, i) => row[column] === parent[fk.references[i]])),
          `${table}: FK (${fk.columns.join(',')})`);
      }
      rows[table].push({ ...row });
    },
  };
}

function fixture() {
  const db = newModel();
  for (const id of ['A', 'B']) db.insert('stations', { id });
  for (const id of ['U', 'V']) db.insert('stream_urls', { id });
  for (const [station_id, stream_url_id] of [['A', 'U'], ['B', 'U'], ['A', 'V']]) {
    db.insert('station_streams', { station_id, stream_url_id });
  }
  for (const [id, stream_url_id] of [['FU', 'U'], ['FV', 'V'], ['FH', null]]) {
    db.insert('url_fingerprints', { id, stream_url_id });
  }
  for (const [id, fingerprint_id, stream_url_id] of [['WU', 'FU', 'U'], ['WV', 'FV', 'V'], ['WH', 'FH', null]]) {
    db.insert('audit_work_items', { id, fingerprint_id, stream_url_id });
    db.insert('audit_results', { id: `result-${id}`, work_item_id: id, stream_url_id, attempt_no: 1 });
  }
  for (const [id, station_id] of [['TA', 'A'], ['TB', 'B']]) {
    db.insert('playback_attempts', { id, request_key: `key-${id}`, station_id, stream_url_id: 'U' });
    db.insert('playback_observations', { id: `O${station_id}`, attempt_id: id, station_id, stream_url_id: 'U', revision: 1 });
  }
  db.insert('authorization_assessments', { id: 'auth-A', station_id: 'A', coverage: 'station' });
  db.insert('authorization_assessments', { id: 'auth-B', station_id: 'B', coverage: 'station' });
  db.insert('authorization_assessments', { id: 'auth-A-U', station_id: 'A', coverage: 'stream', stream_url_id: 'U' });
  db.insert('authorization_assessments', { id: 'auth-A-V', station_id: 'A', coverage: 'stream', stream_url_id: 'V' });
  return db;
}

function validEvent(overrides = {}) {
  return {
    id: 'event-A', station_id: 'A', stream_url_id: 'U', playback_observation_id: 'OA',
    authorization_assessment_id: 'auth-A-U', authorization_coverage: 'stream',
    authorization_stream_url_id: 'U', audit_result_id: 'result-WU', ...overrides,
  };
}

test('el contrato declara claves únicas y FK compuestas exigidas', () => {
  const playbackStages = ['playback_start_result', 'playback_continuity_result', 'video_image_result', 'human_audible_result'];
  assert.deepEqual(definitions.playback_observations.evidenceColumns, playbackStages);
  assert.ok(playbackStages.every(stage => !definitions.audit_results.evidenceColumns.includes(stage)));
  for (const [table, def] of Object.entries(definitions)) {
    for (const fk of def.foreignKeys || []) {
      assert.equal(fk.columns.length, fk.references.length, table);
      assert.ok(definitions[fk.table]?.unique.some(key => sameColumns(key, fk.references)), `${table} referencia clave no única`);
    }
  }
  const requiredFks = [
    ['playback_attempts', ['station_id', 'stream_url_id'], 'station_streams', ['station_id', 'stream_url_id']],
    ['playback_observations', ['attempt_id', 'station_id', 'stream_url_id'], 'playback_attempts', ['id', 'station_id', 'stream_url_id']],
    ['playback_observations', ['station_id', 'stream_url_id'], 'station_streams', ['station_id', 'stream_url_id']],
    ['station_status_events', ['playback_observation_id', 'station_id', 'stream_url_id'], 'playback_observations', ['id', 'station_id', 'stream_url_id']],
    ['station_status_events', ['authorization_assessment_id', 'station_id', 'authorization_coverage'], 'authorization_assessments', ['id', 'station_id', 'coverage']],
    ['station_status_events', ['authorization_assessment_id', 'station_id', 'authorization_stream_url_id'], 'authorization_assessments', ['id', 'station_id', 'stream_url_id']],
    ['station_status_events', ['audit_result_id', 'stream_url_id'], 'audit_results', ['id', 'stream_url_id']],
  ];
  for (const [table, columns, parent, references] of requiredFks) {
    assert.ok(definitions[table].foreignKeys.some(fk =>
      fk.table === parent && sameColumns(fk.columns, columns) && sameColumns(fk.references, references)),
      `${table} necesita FK (${columns.join(',')})`);
  }
});

test('dos estaciones comparten URL con intentos y observaciones distintos', () => {
  const db = fixture();
  db.insert('station_status_events', validEvent());
  db.insert('station_status_events', validEvent({
    id: 'event-B', station_id: 'B', playback_observation_id: 'OB',
    authorization_assessment_id: 'auth-B', authorization_coverage: 'station',
    authorization_stream_url_id: null,
  }));
});

test('rechaza observación o intento atribuidos a otra estación aunque compartan URL', () => {
  const db = fixture();
  assert.throws(() => db.insert('station_status_events', validEvent({ playback_observation_id: 'OB' })), /FK/);
  assert.throws(() => db.insert('playback_observations', {
    id: 'forged', attempt_id: 'TA', station_id: 'B', stream_url_id: 'U', revision: 2,
  }), /FK/);
  assert.throws(() => db.insert('playback_observations', {
    id: 'wrong-url', attempt_id: 'TA', station_id: 'A', stream_url_id: 'V', revision: 2,
  }), /FK/);
});

test('rechaza autorización de otra estación o de otra URL de la misma estación', () => {
  const db = fixture();
  assert.throws(() => db.insert('station_status_events', validEvent({
    authorization_assessment_id: 'auth-B', authorization_coverage: 'station', authorization_stream_url_id: null,
  })), /FK/);
  assert.throws(() => db.insert('station_status_events', validEvent({
    authorization_assessment_id: 'auth-A-V',
  })), /FK/);
  assert.throws(() => db.insert('station_status_events', validEvent({ stream_url_id: 'V' })), /CHECK|FK/);
});

test('los CHECK impiden eludir FK opcionales mediante NULL o cobertura falsa', () => {
  const db = fixture();
  assert.throws(() => db.insert('station_status_events', validEvent({ stream_url_id: null })), /CHECK/);
  assert.throws(() => db.insert('station_status_events', validEvent({ authorization_stream_url_id: null })), /CHECK/);
  assert.throws(() => db.insert('station_status_events', validEvent({ authorization_coverage: null })), /CHECK/);
  assert.throws(() => db.insert('station_status_events', validEvent({
    authorization_coverage: 'station', authorization_stream_url_id: null,
  })), /FK/);
  assert.throws(() => db.insert('authorization_assessments', {
    id: 'bad', station_id: 'A', coverage: 'stream', stream_url_id: null,
  }), /CHECK/);
});

test('comprobación técnica sin estación es válida y no se atribuye a URL diferente', () => {
  const technicalOnly = newModel();
  technicalOnly.insert('url_fingerprints', { id: 'legacy-hash', stream_url_id: null });
  technicalOnly.insert('audit_work_items', { id: 'legacy-work', fingerprint_id: 'legacy-hash', stream_url_id: null });
  technicalOnly.insert('audit_results', { id: 'legacy-result', work_item_id: 'legacy-work', stream_url_id: null, attempt_no: 1 });
  const db = fixture();
  assert.throws(() => db.insert('audit_work_items', { id: 'wrong-url', fingerprint_id: 'FU', stream_url_id: 'V' }), /FK/);
  assert.throws(() => db.insert('audit_results', { id: 'wrong-url', work_item_id: 'WU', stream_url_id: 'V', attempt_no: 2 }), /FK/);
  assert.throws(() => db.insert('station_status_events', validEvent({ audit_result_id: 'result-WV' })), /FK/);
  assert.throws(() => db.insert('station_status_events', validEvent({ audit_result_id: 'result-WH' })), /FK/);
  assert.throws(() => db.insert('station_status_events', validEvent({ audit_result_id: 'result-WU', stream_url_id: null })), /CHECK/);
});

test('identidad de solicitud y revisión evitan duplicados sin impedir nuevos intentos', () => {
  const db = fixture();
  assert.throws(() => db.insert('playback_attempts', {
    id: 'new', request_key: 'key-TA', station_id: 'B', stream_url_id: 'U',
  }), /UNIQUE/);
  assert.throws(() => db.insert('playback_observations', {
    id: 'new-observation', attempt_id: 'TA', station_id: 'A', stream_url_id: 'U', revision: 1,
  }), /UNIQUE/);
  db.insert('playback_observations', {
    id: 'new-revision', attempt_id: 'TA', station_id: 'A', stream_url_id: 'U', revision: 2,
  });
  db.insert('playback_attempts', { id: 'retry', request_key: 'key-retry', station_id: 'A', stream_url_id: 'U' });
});
