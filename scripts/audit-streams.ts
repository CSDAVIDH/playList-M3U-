import { DatabaseSync } from 'node:sqlite';
import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { getRemote } from '../src/backend/integrations/remote';
import { inspectAddress } from '../src/backend/services/inspectAuditStream';
import { admissibleTarget } from '../src/backend/services/auditTarget';

export { inspectAddress } from '../src/backend/services/inspectAuditStream';

async function main(): Promise<void> {
  if (process.argv.length !== 4 || !/^[1-9]\d{0,3}$/.test(process.argv[3])) {
    throw new Error('Uso: audit-streams <staging.sqlite> <máximo-de-intentos: 1-9999>');
  }
  const file = resolve(process.argv[2]);
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error('El staging no es un archivo privado del usuario.');
  }
  const db = new DatabaseSync(file);
  try {
    const marker = db.prepare("SELECT value FROM audit_metadata WHERE key='format'").get() as { value: string } | undefined;
    if (marker?.value !== 'm3ua-source-snapshots-v1') throw new Error('Formato de staging desconocido.');
    db.exec(`CREATE TABLE IF NOT EXISTS stream_checks (
      normalized_url TEXT PRIMARY KEY, checked_at TEXT NOT NULL, duration_ms INTEGER NOT NULL,
      outcome TEXT NOT NULL, error TEXT, status INTEGER, accessible INTEGER NOT NULL,
      format_identified INTEGER NOT NULL, manifest_valid INTEGER NOT NULL, segment_accessible INTEGER NOT NULL,
      requests TEXT NOT NULL
    )`);
    const rows = db.prepare(`SELECT normalized_url FROM (
      SELECT normalized_url FROM entries UNION SELECT normalized_url FROM catalog_urls
    ) u WHERE NOT EXISTS (SELECT 1 FROM stream_checks c WHERE c.normalized_url=u.normalized_url)
    ORDER BY normalized_url`).all() as { normalized_url: string }[];
    const save = db.prepare('INSERT INTO stream_checks VALUES (?,?,?,?,?,?,?,?,?,?,?)');
    const blockedHosts = new Set<string>();
    const previous = db.prepare('SELECT requests FROM stream_checks').all() as { requests: string }[];
    for (const row of previous) {
      for (const event of JSON.parse(row.requests) as { host: string; status: number }[]) {
        if ([401, 403, 429, 503].includes(event.status)) blockedHosts.add(event.host);
      }
    }
    let attempts = 0;
    for (const row of rows) {
      if (attempts >= Number(process.argv[3])) break;
      const host = new URL(row.normalized_url).hostname;
      if (blockedHosts.has(host)) continue;
      const result = await inspectAddress(row.normalized_url, async (target, signal, limit) => {
        if (blockedHosts.has(new URL(target).hostname)) throw new Error('host_deferred');
        await new Promise(resolveDelay => setTimeout(resolveDelay, 1000));
        if (signal.aborted) throw new Error('request_timeout');
        return getRemote(target, signal, limit, undefined, 4, undefined, undefined,
          { connectTimeoutMs: 5000, honorRetryAfter: true, onRedirect: (_status, _from, to) => {
            if (!admissibleTarget(to)) throw new Error('target_deferred');
            if (blockedHosts.has(new URL(to).hostname)) throw new Error('host_deferred');
          } });
      });
      const attempted = result.requests.length > 0 || !['target_deferred', 'host_deferred'].includes(result.error || '');
      if (attempted) attempts++;
      for (const event of result.requests) {
        if ([401, 403, 429, 503].includes(event.status)) blockedHosts.add(event.host);
      }
      save.run(row.normalized_url, result.checkedAt, result.durationMs, result.outcome, result.error,
        result.initialStatus, Number(result.accessible), Number(result.formatIdentified), Number(result.manifestValid),
        Number(result.segmentAccessible), JSON.stringify(result.requests));
      if (attempted && attempts % 10 === 0) console.log(`Intentos de red: ${attempts}.`);
    }
    console.log(`Auditoría técnica parcial: ${attempts} intentos; no se ha probado reproducción.`);
  } finally { db.close(); }
}

if (require.main === module) main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Falló la auditoría técnica.');
  process.exitCode = 1;
});
