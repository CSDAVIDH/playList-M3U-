const { DatabaseSync } = require('node:sqlite');
const { lstatSync, statSync, writeFileSync } = require('node:fs');
const { resolve, basename } = require('node:path');

const [fileArg, historyArg, reportArg] = process.argv.slice(2);
if (!fileArg || !historyArg || !reportArg || process.argv.length !== 5) {
  throw new Error('Uso: report-source-audit <staging.sqlite> <historico.sqlite> <informe.md>');
}
const file = resolve(fileArg);
const stat = lstatSync(file);
if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
  throw new Error('El staging no es un archivo privado del usuario.');
}
const historyStat = statSync(resolve(historyArg));
if (stat.dev === historyStat.dev && stat.ino === historyStat.ino) {
  throw new Error('El staging y el histórico deben ser archivos diferentes.');
}
const db = new DatabaseSync(file);
const history = new DatabaseSync(resolve(historyArg), { readOnly: true });
const norm = value => typeof value === 'string' && value.trim()
  ? value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es')
    .replace(/[._-]+/g, ' ').replace(/\s+/g, ' ').trim() : null;
const safe = value => String(value ?? '—').replace(/[|\r\n]/g, ' ');
const scalar = sql => db.prepare(sql).get().n;
try {
  const marker = db.prepare("SELECT value FROM audit_metadata WHERE key='format'").get();
  if (marker?.value !== 'm3ua-source-snapshots-v1') throw new Error('Formato de staging desconocido.');
  db.exec(`
    CREATE TABLE IF NOT EXISTS matching_keys (
      origin TEXT NOT NULL, source_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      name_key TEXT, country_key TEXT, group_key TEXT, external_id TEXT,
      PRIMARY KEY(origin,source_id,ordinal)
    );
    CREATE INDEX IF NOT EXISTS matching_names ON matching_keys(name_key,country_key,group_key);
    CREATE INDEX IF NOT EXISTS matching_external ON matching_keys(external_id);
    CREATE VIEW IF NOT EXISTS station_candidates AS
      SELECT 'source' AS origin,e.source_id,e.ordinal,e.content_type AS kind,e.name,
        e.tvg_id AS external_id,e.country,e.group_name
      FROM entries e
      UNION ALL
      SELECT 'catalog',c.kind,c.ordinal,c.kind,json_extract(c.payload,'$.name'),
        json_extract(c.payload,'$.epgId'),json_extract(c.payload,'$.country'),
        json_extract(c.payload,'$.category') FROM catalog_records c;
    CREATE VIEW IF NOT EXISTS station_url_candidates AS
      SELECT 'source' AS origin,e.source_id,e.ordinal,0 AS url_ordinal,e.content_type AS kind,
        e.original_url,e.normalized_url,e.url_hash FROM entries e
      UNION ALL
      SELECT 'catalog',c.kind,c.ordinal,c.url_ordinal,c.kind,c.original_url,c.normalized_url,c.url_hash
      FROM catalog_urls c;
    CREATE VIEW IF NOT EXISTS tv_candidates AS SELECT * FROM station_candidates WHERE kind='tv';
    CREATE VIEW IF NOT EXISTS radio_candidates AS SELECT * FROM station_candidates WHERE kind='radio';
    CREATE VIEW IF NOT EXISTS shared_source_urls AS
      SELECT normalized_url,COUNT(DISTINCT source_id) AS source_count,COUNT(*) AS appearances
      FROM entries GROUP BY normalized_url HAVING COUNT(DISTINCT source_id)>1;
    CREATE VIEW IF NOT EXISTS exclusive_source_urls AS
      SELECT normalized_url,MIN(source_id) AS source_id,COUNT(*) AS appearances
      FROM entries GROUP BY normalized_url HAVING COUNT(DISTINCT source_id)=1;
    CREATE VIEW IF NOT EXISTS possible_external_ids AS
      SELECT external_id,COUNT(*) AS candidates FROM matching_keys
      WHERE external_id IS NOT NULL GROUP BY external_id HAVING COUNT(*)>1;
    CREATE VIEW IF NOT EXISTS possible_name_matches AS
      SELECT name_key,country_key,group_key,COUNT(*) AS candidates FROM matching_keys
      WHERE name_key IS NOT NULL AND country_key IS NOT NULL AND group_key IS NOT NULL
      GROUP BY name_key,country_key,group_key HAVING COUNT(*)>1;
  `);
  const insert = db.prepare('INSERT OR IGNORE INTO matching_keys VALUES (?,?,?,?,?,?,?)');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of db.prepare('SELECT * FROM station_candidates').iterate()) {
      insert.run(row.origin, row.source_id, row.ordinal, norm(row.name), norm(row.country), norm(row.group_name),
        typeof row.external_id === 'string' && row.external_id.trim() ? row.external_id.trim().toLowerCase() : null);
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }

  const sources = db.prepare(`SELECT s.id,s.name,s.enabled,s.scope,p.outcome,p.status,p.error,p.content_hash,p.previous_hash,
    p.raw_entries,p.parsed_entries FROM sources s JOIN snapshots p ON p.source_id=s.id ORDER BY s.rowid`).all();
  const oldUrls = history.prepare('SELECT DISTINCT url_hash FROM occurrences WHERE source_id=?');
  const newUrls = db.prepare('SELECT DISTINCT url_hash FROM entries WHERE source_id=?');
  const lines = [
    '# Auditoría de fuentes TV/radio: resultados parciales',
    '',
    `Fecha del informe: ${new Date().toISOString()}. Staging privado: \`${basename(file)}\`.`,
    'No se han publicado catálogos ni modificado los JSON originales. No hay reproducción ni audio humano confirmados.',
    '',
    '## Cobertura',
    '',
    `- Fuentes inventariadas: ${sources.length}; capturas válidas: ${scalar("SELECT count(*) n FROM snapshots WHERE outcome='valid'")}.`,
    `- Entradas indexadas, incluida la referencia manual: ${scalar('SELECT count(*) n FROM entries')}; radio candidata: ${scalar("SELECT count(*) n FROM entries WHERE content_type='radio'")}; tipo pendiente: ${scalar("SELECT count(*) n FROM entries WHERE content_type='pending'")}.`,
    `- Registros locales de referencia: ${scalar("SELECT count(*) n FROM catalog_records WHERE kind='tv'")} TV y ${scalar("SELECT count(*) n FROM catalog_records WHERE kind='radio'")} radio; ${scalar("SELECT count(*) n FROM catalog_urls WHERE kind='radio'") - scalar("SELECT count(*) n FROM catalog_records WHERE kind='radio'")} URLs adicionales de radio.`,
    `- URLs distintas observadas: ${scalar('SELECT count(*) n FROM (SELECT normalized_url FROM entries UNION SELECT normalized_url FROM catalog_urls)')}.`,
    `- URLs repetidas en fuentes: ${scalar('SELECT count(*) n FROM shared_source_urls')}; URLs observadas en una sola fuente: ${scalar('SELECT count(*) n FROM exclusive_source_urls')}. Son URLs, no estaciones confirmadas ni exclusividad definitiva.`,
    `- Identificadores externos repetidos: ${scalar('SELECT count(*) n FROM possible_external_ids')}; grupos de nombre, país y grupo normalizados coincidentes: ${scalar('SELECT count(*) n FROM possible_name_matches')}. Son candidatos a revisión, no fusiones.`,
    '',
    '## Fuentes',
    '',
    'Las columnas de altas y ausencias comparan hashes de URLs con la captura histórica cuando existe. No demuestran que una estación haya aparecido o desaparecido; la evidencia histórica es incompleta. La fuente manual es una referencia generada desde el registro explícito de la aplicación, no una lista descargada.',
    '',
    '| Fuente | Habilitada por defecto | Resultado | HTTP | Entradas válidas / declaradas | Cambio de bytes | URLs nuevas / ausentes |',
    '| --- | --- | --- | ---: | ---: | --- | ---: |',
  ];
  for (const source of sources) {
    let delta = '—';
    if (source.outcome === 'valid' && source.previous_hash) {
      const old = new Set(oldUrls.all(source.id).map(row => row.url_hash));
      const current = new Set(newUrls.all(source.id).map(row => row.url_hash));
      delta = `${[...current].filter(item => !old.has(item)).length} / ${[...old].filter(item => !current.has(item)).length}`;
    }
    const changed = source.outcome === 'valid' && source.previous_hash
      ? source.content_hash === source.previous_hash ? 'no' : 'sí' : 'sin comparación';
    lines.push(`| ${safe(source.name)} (\`${safe(source.id)}\`) | ${source.enabled === null ? 'no aplica' : source.enabled ? 'sí' : 'no'} | ${safe(source.outcome)}${source.error ? `: ${safe(source.error)}` : ''} | ${safe(source.status)} | ${safe(source.parsed_entries)} / ${safe(source.raw_entries)} | ${changed} | ${delta} |`);
  }
  const hasChecks = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stream_checks'").get();
  lines.push('', '## URLs y reproducción', '');
  if (hasChecks) {
    db.exec(`CREATE VIEW IF NOT EXISTS station_url_results AS
      SELECT u.*,COALESCE(c.outcome,'not_checked') AS technical_outcome,c.checked_at,c.duration_ms,c.error,
        c.status,c.accessible,c.format_identified,c.manifest_valid,c.segment_accessible,c.requests,
        'not_tested' AS playback_started,'not_tested' AS playback_sustained,'not_tested' AS human_audio
      FROM station_url_candidates u LEFT JOIN stream_checks c ON c.normalized_url=u.normalized_url`);
    const total = scalar('SELECT count(*) n FROM (SELECT normalized_url FROM entries UNION SELECT normalized_url FROM catalog_urls)');
    const checks = scalar('SELECT count(*) n FROM stream_checks');
    const media = scalar("SELECT count(*) n FROM stream_checks WHERE outcome='technical_media'");
    const failed = scalar("SELECT count(*) n FROM stream_checks WHERE outcome='technical_failure'");
    const deferred = scalar("SELECT count(*) n FROM stream_checks WHERE outcome='deferred'");
    const segments = scalar('SELECT count(*) n FROM stream_checks WHERE segment_accessible=1');
    lines.push(`- ${checks} URLs con resultado nuevo: ${media} con formato multimedia identificado, ${failed} con fallo técnico y ${deferred} aplazadas; ${total - checks} sin resultado nuevo.`);
    lines.push(`- ${segments} verificaron manifiesto y segmento HLS; esto no acredita reproducción iniciada ni mantenida.`);
  } else lines.push('- No se ha ejecutado un lote nuevo de comprobación de URLs.');
  lines.push('- Reproducciones por estación/URL, escucha humana y autorización por estación: pendientes de verificar.',
    '- Propuestas de estado: no hay evidencia suficiente para proponer cambios a active o inactive. Las candidatas permanecen pendientes de revisión.',
    '',
    '## Consulta del staging privado',
    '',
    '- `tv_candidates`, `radio_candidates`, `station_candidates` y `station_url_candidates` conservan candidatos, URLs y procedencia por fuente y ordinal; no representan una fusión confirmada.',
    '- `station_url_results` enlaza resultados técnicos con cada candidata y marca la reproducción individual como no comprobada en esta auditoría.',
    '- `shared_source_urls`, `exclusive_source_urls`, `possible_external_ids` y `possible_name_matches` permiten localizar coincidencias y revisiones.',
    '- `snapshots`, `snapshot_attempts`, `source_redirects`, `entries`, `catalog_records`, `catalog_urls` y `stream_checks` conservan evidencias y resultados parciales.',
    '- El archivo puede contener URLs y metadatos sensibles: conservarlo privado y no publicarlo.',
    '',
    '## Pendientes',
    '',
    '- Procesar fuentes fallidas o aplazadas solo cuando sea apropiado; revisar otros navegadores del propietario.',
    '- Clasificar entradas ambiguas, revisar identidades, permisos, URLs, alternativas y procedencias; la similitud de nombres no autoriza fusionar.',
    '- Completar comprobaciones técnicas y reproducción individual con evidencia humana cuando corresponda.',
    '- Implementar resolución manual, conciliación con registros existentes y publicación transaccional e idempotente antes de solicitar aprobación.',
    '- Los resultados históricos y nuevos son ejecuciones distintas; no se reconstruyen URLs ausentes del histórico.',
    '');
  writeFileSync(resolve(reportArg), `${lines.join('\n')}\n`, { flag: 'wx', mode: 0o600 });
  console.log(`Informe privado creado: ${basename(reportArg)}`);
} finally {
  history.close();
  db.close();
}
