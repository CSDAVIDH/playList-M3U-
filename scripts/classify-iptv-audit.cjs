const CLASSIFIER_VERSION = 1;
const BATCH_SIZE = 500;

function classifyEntry({ name, tvg_id: tvgId, group_name: groupName }) {
  const normalizedName = (name || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const group = (groupName || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  const id = (tvgId || '').trim().toLowerCase();
  const radioGroup = /^radios?(?:_|[\s-]|$)/.test(group);
  const radioId = /\.radio(?:@[^@]+)?$/.test(id);
  const televisionName = /\b(?:tv|television|televisao)\b/.test(normalizedName);
  const radioName = /\bradio\b/.test(normalizedName);
  const radioMarker = radioGroup || radioId || radioName;

  if (televisionName && radioMarker) {
    return { type: 'pending', reason: 'conflicting-markers' };
  }
  if (radioGroup && radioId) {
    return { type: 'radio', reason: 'radio-group-and-identifier' };
  }
  if (group === 'tv' && televisionName && id && !radioName && !radioId) {
    return { type: 'tv', reason: 'tv-group-name-and-identifier' };
  }
  if (group === 'vod' && /\bs\d{1,2}e\d{1,3}\b/.test(normalizedName)) {
    return { type: 'unsupported', reason: 'vod-group-and-episode' };
  }
  return { type: 'pending', reason: televisionName ? 'unconfirmed-tv-marker'
    : radioMarker ? 'unconfirmed-radio-marker' : 'insufficient-evidence' };
}

function run(databasePath) {
  if (!databasePath) throw new Error('Uso: node scripts/classify-iptv-audit.cjs <base-de-auditoria.sqlite>');
  if (!require('node:fs').statSync(databasePath).isFile()) throw new Error('La base de auditoría debe ser un archivo existente.');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(databasePath);
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='occurrences'").get()) {
      throw new Error('La base no contiene el inventario occurrences.');
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS content_classifications (
        source_id TEXT NOT NULL, ordinal INTEGER NOT NULL, classifier_version INTEGER NOT NULL,
        content_type TEXT NOT NULL CHECK(content_type IN ('tv','radio','pending','unsupported')),
        reason TEXT NOT NULL, classified_at TEXT NOT NULL,
        PRIMARY KEY (source_id, ordinal, classifier_version)
      );
      CREATE VIEW IF NOT EXISTS audit_url_classifications_v1 AS
        SELECT o.url_hash,
          CASE
            WHEN COUNT(c.source_id) <> COUNT(*) THEN 'pending'
            WHEN SUM(c.reason='conflicting-markers') > 0 THEN 'pending'
            WHEN SUM(c.content_type='radio') > 0 AND
              (SUM(c.content_type IN ('tv','unsupported')) > 0 OR SUM(c.reason='unconfirmed-tv-marker') > 0) THEN 'pending'
            WHEN SUM(c.content_type='tv') > 0 AND
              (SUM(c.content_type IN ('radio','unsupported')) > 0 OR SUM(c.reason='unconfirmed-radio-marker') > 0) THEN 'pending'
            WHEN SUM(c.content_type='unsupported') > 0 AND
              (SUM(c.content_type IN ('tv','radio')) > 0 OR SUM(c.reason IN ('unconfirmed-tv-marker','unconfirmed-radio-marker')) > 0) THEN 'pending'
            WHEN SUM(c.content_type='radio') > 0 THEN 'radio'
            WHEN SUM(c.content_type='tv') > 0 THEN 'tv'
            WHEN SUM(c.content_type='unsupported') > 0 THEN 'unsupported'
            ELSE 'pending'
          END AS content_type
        FROM occurrences o LEFT JOIN content_classifications c
          ON c.source_id=o.source_id AND c.ordinal=o.ordinal AND c.classifier_version=1
        GROUP BY o.url_hash;
      CREATE VIEW IF NOT EXISTS audit_source_progress_v1 AS
        SELECT o.source_id, COUNT(*) AS entries,
          SUM(c.content_type='tv') AS tv_entries,
          SUM(c.content_type='radio') AS radio_entries,
          SUM(c.content_type='unsupported') AS unsupported_entries,
          SUM(CASE WHEN c.content_type='pending' OR c.content_type IS NULL THEN 1 ELSE 0 END) AS pending_entries
        FROM occurrences o LEFT JOIN content_classifications c
          ON c.source_id=o.source_id AND c.ordinal=o.ordinal AND c.classifier_version=1
        GROUP BY o.source_id;
    `);
    const next = db.prepare(`SELECT o.source_id, o.ordinal, o.name, o.tvg_id, o.group_name
      FROM occurrences o
      WHERE NOT EXISTS (SELECT 1 FROM content_classifications c
        WHERE c.source_id=o.source_id AND c.ordinal=o.ordinal AND c.classifier_version=?)
      ORDER BY o.rowid LIMIT ?`);
    const save = db.prepare('INSERT INTO content_classifications VALUES (?,?,?,?,?,?)');
    let processed = 0;
    for (;;) {
      const entries = next.all(CLASSIFIER_VERSION, BATCH_SIZE);
      if (!entries.length) break;
      db.exec('BEGIN IMMEDIATE');
      try {
        const classifiedAt = new Date().toISOString();
        for (const entry of entries) {
          const result = classifyEntry(entry);
          save.run(entry.source_id, entry.ordinal, CLASSIFIER_VERSION, result.type, result.reason, classifiedAt);
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      processed += entries.length;
      console.log(`Entradas clasificadas en esta ejecución: ${processed}`);
    }
    const totals = db.prepare(`SELECT content_type, COUNT(*) AS count FROM content_classifications
      WHERE classifier_version=? GROUP BY content_type ORDER BY content_type`).all(CLASSIFIER_VERSION);
    for (const total of totals) console.log(`${total.content_type}: ${total.count}`);
    const urlTotals = db.prepare(`SELECT content_type, COUNT(*) AS count
      FROM audit_url_classifications_v1 GROUP BY content_type ORDER BY content_type`).all();
    for (const total of urlTotals) console.log(`URL ${total.content_type}: ${total.count}`);
  } finally {
    db.close();
  }
}

if (require.main === module) run(process.argv[2]);

module.exports = { classifyEntry };
