const { DatabaseSync } = require('node:sqlite');
const { lstatSync, writeFileSync } = require('node:fs');
const { resolve, basename } = require('node:path');
const { VERSION } = require('./classify-source-staging.cjs');

const [fileArg, reportArg, summaryArg] = process.argv.slice(2);
if (!fileArg || !reportArg || !summaryArg || process.argv.length !== 5) {
  throw new Error('Uso: report-phase52 <staging.sqlite> <informe.md> <resumen.json>');
}
const file = resolve(fileArg);
const stat = lstatSync(file);
if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
  throw new Error('El staging no es un archivo privado del usuario.');
}
const db = new DatabaseSync(file, { readOnly: true });
const one = sql => db.prepare(sql).get().n;
const safe = value => String(value ?? '—').replace(/[|\r\n]/g, ' ');
try {
  const run = db.prepare('SELECT state,finished_at FROM phase52_runs WHERE classifier_version=?').get(VERSION);
  if (!run || run.state !== 'completed') throw new Error('La clasificación no está completa.');
  const total = one("SELECT count(*) n FROM phase52_classifications WHERE classifier_version='phase52-v1'");
  const entries = one('SELECT count(*) n FROM entries');
  if (total !== entries) throw new Error('El total clasificado no coincide con las entradas.');
  const grouped = db.prepare(`SELECT media_type,classification_confidence,count(*) n
    FROM phase52_classifications WHERE classifier_version=? GROUP BY media_type,classification_confidence`).all(VERSION);
  const byType = { tv: 0, radio: 0, undetermined: 0 };
  const byConfidence = { high: 0, medium: 0, low: 0 };
  for (const row of grouped) { byType[row.media_type] += row.n; byConfidence[row.classification_confidence] += row.n; }
  const reasons = db.prepare(`SELECT classification_reason,count(*) n FROM phase52_classifications
    WHERE classifier_version=? GROUP BY classification_reason ORDER BY n DESC`).all(VERSION);
  const prior = db.prepare(`SELECT c.media_type,count(*) n FROM entries e JOIN phase52_classifications c
    ON e.source_id=c.source_id AND e.ordinal=c.source_entry_id
    WHERE c.classifier_version=? AND e.content_type='pending' GROUP BY c.media_type`).all(VERSION);
  const baseline = Object.fromEntries(prior.map(row => [row.media_type, row.n]));
  const baselineTotal = Object.values(baseline).reduce((a, b) => a + b, 0);
  const urlMatches = one(`SELECT count(*) n FROM (SELECT DISTINCT source_id,source_entry_id FROM phase52_catalog_links
    WHERE classifier_version='phase52-v1' AND url_match=1)`);
  const idMatches = one(`SELECT count(*) n FROM (SELECT DISTINCT source_id,source_entry_id FROM phase52_catalog_links
    WHERE classifier_version='phase52-v1' AND identifier_match=1)`);
  const conflicts = one(`SELECT count(*) n FROM phase52_catalog_links
    WHERE classifier_version='phase52-v1' AND identifier_conflict=1`);
  const sources = db.prepare(`SELECT s.id,s.name,
    count(DISTINCT CASE WHEN x.source_id=s.id THEN x.normalized_url END) AS exclusive_urls,
    (SELECT count(*) FROM entries e WHERE e.source_id=s.id) AS appearances
    FROM sources s LEFT JOIN exclusive_source_urls x ON x.source_id=s.id
    GROUP BY s.id,s.name ORDER BY s.rowid`).all();
  const now = new Date().toISOString();
  const summary = {
    version: 1, generatedAt: now, totalEntries: total, priorPending: baselineTotal,
    mediaType: byType, confidence: byConfidence,
    catalogUrlEntries: urlMatches, catalogIdentifierEntries: idMatches, identifierConflicts: conflicts,
    pendingActivity: one("SELECT count(*) n FROM phase52_classifications WHERE classifier_version='phase52-v1' AND activity_status='pending' AND activity_checked_at IS NULL"),
  };
  const lines = [
    '# Fase 5.2: clasificación local y conciliación preliminar',
    '',
    `Fecha: ${now}. Staging privado: \`${basename(file)}\`. No se consultaron URLs de streaming.`,
    'No se fusionaron estaciones, cambiaron estados ni publicaron catálogos.',
    '',
    '## Clasificación',
    '',
    `- ${total} entradas procesadas de ${entries}; TV ${byType.tv}, radio ${byType.radio}, sin determinar ${byType.undetermined}.`,
    `- Confianza alta ${byConfidence.high}, media ${byConfidence.medium}, baja ${byConfidence.low}.`,
    `- De las ${baselineTotal} previamente pendientes: TV ${baseline.tv || 0}, radio ${baseline.radio || 0}, sin determinar ${baseline.undetermined || 0}.`,
    `- Actividad pendiente y fecha de actividad nula: ${summary.pendingActivity}. Esto no borra las comprobaciones técnicas anteriores.`,
    '',
    '| Motivo | Entradas |',
    '| --- | ---: |',
    ...reasons.map(row => `| ${safe(row.classification_reason)} | ${row.n} |`),
    '',
    'Un atributo explícito prevalece si no hay contradicción; una coincidencia con catálogo exige URL única e identificador externo igual para clasificar. Un grupo claro aporta confianza media. El nombre sin otra evidencia es solo una pista; la extensión nunca determina el tipo.',
    '',
    '## Conciliación',
    '',
    `- ${urlMatches} entradas coinciden por URL exacta normalizada con algún registro JSON; ${idMatches} coinciden por identificador. No son necesariamente estaciones idénticas.`,
    `- ${conflicts} relaciones tienen URL coincidente e identificadores contradictorios; requieren revisión.`,
    `- ${one('SELECT count(*) n FROM shared_source_urls')} URLs aparecen en varias fuentes; ${one('SELECT count(*) n FROM exclusive_source_urls')} aparecen en una sola fuente observada.`,
    `- ${one('SELECT count(*) n FROM phase52_catalog_alternatives')} registros JSON tienen más de una URL; ${one('SELECT count(*) n FROM phase52_shared_catalog_urls')} URLs aparecen en varios registros JSON.`,
    `- ${one('SELECT count(*) n FROM phase52_conflicting_media_ids')} identificadores aparecen con clasificaciones TV y radio. No se declaran estaciones duplicadas ni exclusivas sin conciliar identidades y fuentes no procesadas.`,
    '',
    '| Fuente | Apariciones | URLs observadas solo en esta fuente |',
    '| --- | ---: | ---: |',
    ...sources.map(row => `| ${safe(row.name)} (\`${safe(row.id)}\`) | ${row.appearances} | ${row.exclusive_urls} |`),
    '',
    'Las URLs exclusivas son candidatas, no una lista confirmada de canales exclusivos. Los datos se localizan por `source_id` y `source_entry_id` en `phase52_classified_entries`; el ordinal corresponde a las entradas válidas parseadas de la captura, no a una línea universal del archivo.',
    '',
    '## Actividad, evidencia y prioridad futuras',
    '',
    '- Tipo y confianza son independientes del estado de actividad, habilitación y autorización. Un fallo aislado no convierte una estación en inactiva.',
    '- La comprobación de URL y la observación de reproducción estación-URL son evidencias distintas. El audio requiere confirmación humana.',
    '- La prioridad futura pertenecerá a cada relación estación-URL e incluirá versión de modelo, fecha, cobertura y evidencia de éxitos, continuidad, inicio, interrupciones, errores, antigüedad, horario y recuperaciones.',
    '- Sin evidencia suficiente la puntuación y la confianza numérica serán nulas. No se define fórmula, umbral ni transición automática; la prioridad no sustituye autorización ni actividad.',
    '',
    '## Limitaciones y acceso',
    '',
    '- Siguen sin determinarse las entradas ambiguas, estaciones exclusivas, fusiones y conflictos; las fuentes con error o ausentes impiden afirmar cobertura completa.',
    '- El informe y SQLite contienen información interna y deben mantenerse privados. El resumen para la interfaz administrativa no incluye URLs.',
    '- El reproductor existente y los datos históricos públicos requieren revisión específica de privacidad; no se modificaron en esta clasificación.',
    '- No se conectó PostgreSQL ni Neon, y los JSON originales no se modificaron.',
    '',
  ];
  writeFileSync(resolve(reportArg), `${lines.join('\n')}\n`, { flag: 'wx', mode: 0o600 });
  writeFileSync(resolve(summaryArg), `${JSON.stringify(summary)}\n`, { flag: 'wx', mode: 0o600 });
  console.log(`Informe y resumen privados creados: ${basename(reportArg)}, ${basename(summaryArg)}.`);
} finally { db.close(); }
