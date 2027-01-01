const { createHash } = require('node:crypto');
const { lstatSync } = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { resolve } = require('node:path');

const VERSION = 'phase52-v1';
const BATCH_SIZE = 500;
const normalize = value => typeof value === 'string'
  ? value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es')
    .replace(/[._-]+/g, ' ').replace(/\s+/g, ' ').trim() : '';
const normalizeId = value => typeof value === 'string' ? value.trim().toLowerCase() : '';

function typeMarkers(value) {
  const text = normalize(value);
  return {
    radio: /(?:^|[^a-z0-9])(?:radio|radios|emisoras)(?:$|[^a-z0-9])/.test(text),
    tv: /(?:^|[^a-z0-9])(?:tv|television|televisao)(?:$|[^a-z0-9])/.test(text),
  };
}

function classify(entry, matches) {
  const explicit = new Set();
  const attrs = entry.attributes || {};
  if (String(attrs.radio || '').trim().toLowerCase() === 'true') explicit.add('radio');
  for (const key of ['type', 'media-type', 'tvg-type']) {
    const value = String(attrs[key] || '').trim().toLowerCase();
    if (['tv', 'television', 'televisión'].includes(value)) explicit.add('tv');
    if (value === 'radio') explicit.add('radio');
  }
  const group = typeMarkers(entry.group);
  const name = typeMarkers(entry.name);
  const groupType = group.radio !== group.tv ? group.radio ? 'radio' : 'tv' : null;
  const urlMatches = matches.filter(match => match.urlMatch);
  const strong = urlMatches.length === 1 && urlMatches[0].idMatch ? urlMatches[0].kind : null;
  if (explicit.size > 1 || (group.radio && group.tv)) {
    return { mediaType: 'undetermined', confidence: 'low', reason: 'conflicting_type_markers' };
  }
  const explicitType = [...explicit][0];
  if ((explicitType && strong && explicitType !== strong) ||
      (explicitType && groupType && explicitType !== groupType) ||
      (strong && groupType && strong !== groupType)) {
    return { mediaType: 'undetermined', confidence: 'low', reason: 'conflicting_type_evidence' };
  }
  if (explicitType) return { mediaType: explicitType, confidence: 'high', reason: 'explicit_attribute' };
  if (strong) return { mediaType: strong, confidence: 'high', reason: 'unique_catalog_url_and_id' };
  if (groupType) return { mediaType: groupType, confidence: 'medium', reason: 'clear_group' };
  if (name.radio || name.tv) return { mediaType: 'undetermined', confidence: 'low', reason: 'name_hint_only' };
  return { mediaType: 'undetermined', confidence: 'low', reason: 'insufficient_evidence' };
}

function prepareMatches(row, indexes) {
  const id = normalizeId(row.tvg_id);
  const found = new Map();
  for (const item of indexes.urls.get(row.normalized_url) || []) {
    found.set(`${item.kind}:${item.ordinal}`, { ...item, urlMatch: true });
  }
  for (const item of indexes.ids.get(id) || []) {
    const key = `${item.kind}:${item.ordinal}`;
    if (!found.has(key)) found.set(key, { ...item, urlMatch: false });
  }
  return [...found.values()].map(item => ({
    ...item, idMatch: !!id && !!item.externalId && id === item.externalId,
    idConflict: !!id && !!item.externalId && id !== item.externalId,
  }));
}

function inputFingerprint(db) {
  const digest = createHash('sha256');
  for (const [table, order] of [['entries', 'source_id,ordinal'], ['catalog_records', 'kind,ordinal'],
    ['catalog_urls', 'kind,ordinal,url_ordinal'], ['snapshots', 'source_id']]) {
    digest.update(`${table}\n`);
    for (const row of db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).iterate()) {
      digest.update(JSON.stringify(row, (_key, value) =>
        value instanceof Uint8Array ? { byteLength: value.byteLength, sha256: createHash('sha256').update(value).digest('hex') } : value));
      digest.update('\n');
    }
  }
  return digest.digest('hex');
}

function createSchema(db) {
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS phase52_runs (
      classifier_version TEXT PRIMARY KEY, input_fingerprint TEXT NOT NULL,
      started_at TEXT NOT NULL, finished_at TEXT, state TEXT NOT NULL CHECK(state IN ('running','completed'))
    );
    CREATE TABLE IF NOT EXISTS phase52_classifications (
      classifier_version TEXT NOT NULL REFERENCES phase52_runs,
      source_id TEXT NOT NULL, source_entry_id INTEGER NOT NULL,
      media_type TEXT NOT NULL CHECK(media_type IN ('tv','radio','undetermined')),
      classification_confidence TEXT NOT NULL CHECK(classification_confidence IN ('high','medium','low')),
      classification_reason TEXT NOT NULL,
      activity_status TEXT NOT NULL DEFAULT 'pending' CHECK(activity_status='pending'),
      activity_checked_at TEXT CHECK(activity_checked_at IS NULL),
      classified_at TEXT NOT NULL,
      PRIMARY KEY(classifier_version,source_id,source_entry_id),
      FOREIGN KEY(source_id,source_entry_id) REFERENCES entries(source_id,ordinal)
    );
    CREATE INDEX IF NOT EXISTS phase52_media ON phase52_classifications(classifier_version,media_type,classification_confidence);
    CREATE TABLE IF NOT EXISTS phase52_catalog_links (
      classifier_version TEXT NOT NULL, source_id TEXT NOT NULL, source_entry_id INTEGER NOT NULL,
      catalog_kind TEXT NOT NULL, catalog_ordinal INTEGER NOT NULL,
      url_match INTEGER NOT NULL CHECK(url_match IN (0,1)),
      identifier_match INTEGER NOT NULL CHECK(identifier_match IN (0,1)),
      identifier_conflict INTEGER NOT NULL CHECK(identifier_conflict IN (0,1)),
      PRIMARY KEY(classifier_version,source_id,source_entry_id,catalog_kind,catalog_ordinal),
      FOREIGN KEY(classifier_version,source_id,source_entry_id)
        REFERENCES phase52_classifications(classifier_version,source_id,source_entry_id),
      FOREIGN KEY(catalog_kind,catalog_ordinal) REFERENCES catalog_records(kind,ordinal)
    );
    CREATE INDEX IF NOT EXISTS phase52_link_catalog ON phase52_catalog_links(classifier_version,catalog_kind,catalog_ordinal);
    CREATE VIEW IF NOT EXISTS phase52_classified_entries AS
      SELECT c.*,e.name,e.original_url,e.normalized_url,e.tvg_id,e.country,e.group_name
      FROM phase52_classifications c JOIN entries e
        ON e.source_id=c.source_id AND e.ordinal=c.source_entry_id;
    CREATE VIEW IF NOT EXISTS phase52_catalog_alternatives AS
      SELECT kind,ordinal,COUNT(DISTINCT normalized_url) AS url_count
      FROM catalog_urls GROUP BY kind,ordinal HAVING COUNT(DISTINCT normalized_url)>1;
    CREATE VIEW IF NOT EXISTS phase52_shared_catalog_urls AS
      SELECT normalized_url,COUNT(*) AS relations FROM
        (SELECT DISTINCT kind,ordinal,normalized_url FROM catalog_urls)
      GROUP BY normalized_url HAVING COUNT(*)>1;
    CREATE VIEW IF NOT EXISTS phase52_conflicting_media_ids AS
      SELECT lower(trim(e.tvg_id)) AS external_id,COUNT(*) AS entries
      FROM entries e JOIN phase52_classifications c
        ON c.source_id=e.source_id AND c.source_entry_id=e.ordinal
      WHERE c.classifier_version='phase52-v1' AND e.tvg_id IS NOT NULL AND trim(e.tvg_id)<>''
      GROUP BY lower(trim(e.tvg_id))
      HAVING COUNT(DISTINCT CASE WHEN c.media_type IN ('tv','radio') THEN c.media_type END)>1;
  `);
}

function indexes(db) {
  const urls = new Map(), ids = new Map();
  const records = new Map();
  for (const row of db.prepare('SELECT kind,ordinal,payload FROM catalog_records').iterate()) {
    const item = JSON.parse(row.payload);
    const value = { kind: row.kind, ordinal: row.ordinal, externalId: normalizeId(item.epgId) };
    records.set(`${row.kind}:${row.ordinal}`, value);
    if (value.externalId) ids.set(value.externalId, [...(ids.get(value.externalId) || []), value]);
  }
  for (const row of db.prepare('SELECT kind,ordinal,normalized_url FROM catalog_urls').iterate()) {
    const record = records.get(`${row.kind}:${row.ordinal}`);
    if (!record) throw new Error('URL local sin registro de catálogo.');
    const existing = urls.get(row.normalized_url) || [];
    if (!existing.some(item => item.kind === record.kind && item.ordinal === record.ordinal)) existing.push(record);
    urls.set(row.normalized_url, existing);
  }
  return { urls, ids };
}

function run(file, afterBatch) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error('El staging no es un archivo privado del usuario.');
  }
  const db = new DatabaseSync(file);
  try {
    const marker = db.prepare("SELECT value FROM audit_metadata WHERE key='format'").get();
    if (marker?.value !== 'm3ua-source-snapshots-v1') throw new Error('Formato de staging desconocido.');
    createSchema(db);
    const fingerprint = inputFingerprint(db);
    const previous = db.prepare('SELECT input_fingerprint,state FROM phase52_runs WHERE classifier_version=?').get(VERSION);
    if (previous && previous.input_fingerprint !== fingerprint) throw new Error('Las entradas cambiaron; se requiere otra versión de clasificación.');
    db.prepare(`INSERT OR IGNORE INTO phase52_runs
      (classifier_version,input_fingerprint,started_at,state) VALUES (?,?,?,'running')`)
      .run(VERSION, fingerprint, new Date().toISOString());
    const lookup = indexes(db);
    const next = db.prepare(`SELECT e.* FROM entries e
      WHERE NOT EXISTS (SELECT 1 FROM phase52_classifications c
        WHERE c.classifier_version=? AND c.source_id=e.source_id AND c.source_entry_id=e.ordinal)
      ORDER BY e.source_id,e.ordinal LIMIT ?`);
    const save = db.prepare(`INSERT INTO phase52_classifications
      (classifier_version,source_id,source_entry_id,media_type,classification_confidence,classification_reason,
       activity_status,activity_checked_at,classified_at) VALUES (?,?,?,?,?,?,'pending',NULL,?)`);
    const link = db.prepare('INSERT INTO phase52_catalog_links VALUES (?,?,?,?,?,?,?,?)');
    for (;;) {
      const rows = next.all(VERSION, BATCH_SIZE);
      if (!rows.length) break;
      db.exec('BEGIN IMMEDIATE');
      try {
        const now = new Date().toISOString();
        for (const row of rows) {
          const metadata = JSON.parse(row.metadata);
          const matches = prepareMatches(row, lookup);
          const result = classify({ name: row.name, group: row.group_name, attributes: metadata.attributes }, matches);
          save.run(VERSION, row.source_id, row.ordinal, result.mediaType, result.confidence, result.reason, now);
          for (const match of matches) link.run(VERSION, row.source_id, row.ordinal, match.kind, match.ordinal,
            Number(match.urlMatch), Number(match.idMatch), Number(match.urlMatch && match.idConflict));
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      if (afterBatch) afterBatch(rows.length);
    }
    if (inputFingerprint(db) !== fingerprint) throw new Error('Las entradas cambiaron durante la clasificación.');
    db.prepare("UPDATE phase52_runs SET state='completed',finished_at=COALESCE(finished_at,?) WHERE classifier_version=?")
      .run(new Date().toISOString(), VERSION);
    const result = db.prepare('SELECT count(*) AS total FROM phase52_classifications WHERE classifier_version=?').get(VERSION);
    console.log(`Entradas clasificadas: ${result.total}.`);
  } finally { db.close(); }
}

if (require.main === module) {
  try {
    if (process.argv.length !== 3) throw new Error('Uso: classify-source-staging <staging.sqlite>');
    run(resolve(process.argv[2]));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Falló la clasificación.');
    process.exitCode = 1;
  }
}

module.exports = { classify, normalize, prepareMatches, run, VERSION };
