import 'server-only';

import type { Availability } from '../../shared/availability';
import { getRemote } from '../integrations/remote';
import { admissibleTarget } from './auditTarget';
import { inspectAddress } from './inspectAuditStream';
import { acquireLocal, allowLocal } from './localLimits';
import { readRecoveredEntries, recoveredId } from './recoveredCatalog';
import type { RecoveredEntry } from './recoveredCatalog';
import { openStaging } from './stagingDatabase';

export async function auditRecoveredEntry(entry: RecoveredEntry) {
  let release: (() => void) | null = null;
  const deadline = Date.now() + 30_000;
  while (!(release = acquireLocal('staging-network', 1)) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  if (!release) throw new Error('Hay otra comprobación en curso.');
  try {
    while (!allowLocal('recovered-check-rate', 1, 1000)) await new Promise(resolve => setTimeout(resolve, 200));
    const db = openStaging(false);
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS phase62_stream_attempts (
        id INTEGER PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id), snapshot_checked_at TEXT,
        ordinal INTEGER NOT NULL, original_url TEXT NOT NULL, checked_at TEXT NOT NULL,
        duration_ms INTEGER NOT NULL, outcome TEXT NOT NULL, error TEXT, status INTEGER,
        accessible INTEGER NOT NULL, format_identified INTEGER NOT NULL, manifest_valid INTEGER NOT NULL,
        segment_accessible INTEGER NOT NULL, requests TEXT NOT NULL
      )`);
      const result = await inspectAddress(entry.url, (target, signal, limit) =>
        getRemote(target, signal, limit, undefined, 0, undefined, undefined, {
          connectTimeoutMs: 5000, honorRetryAfter: true,
          onRedirect: (_status, _from, to) => { if (!admissibleTarget(to)) throw new Error('target_deferred'); },
        }));
      db.prepare(`INSERT INTO phase62_stream_attempts
        (source_id,snapshot_checked_at,ordinal,original_url,checked_at,duration_ms,outcome,error,status,
         accessible,format_identified,manifest_valid,segment_accessible,requests)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        entry.sourceId, entry.snapshot, entry.ordinal, entry.url, result.checkedAt, result.durationMs, result.outcome,
        result.error, result.initialStatus, Number(result.accessible), Number(result.formatIdentified),
        Number(result.manifestValid), Number(result.segmentAccessible), JSON.stringify(result.requests));
      return result;
    } finally { db.close(); }
  } finally { release(); }
}

export async function checkRecoveredStream(url: string, id?: string): Promise<Availability> {
  const entry = readRecoveredEntries().find(item => item.url === url && item.type !== 'undetermined' &&
    (!id || recoveredId(item.type, item.url) === id));
  if (!entry) throw new Error('La aparición ya no está disponible.');
  const result = await auditRecoveredEntry(entry);
  return {
    status: 'unknown', checkedAt: result.checkedAt, durationMs: result.durationMs,
    detail: result.outcome === 'technical_media'
      ? 'Se detectó contenido multimedia; la reproducción no está confirmada.'
      : 'La comprobación no confirma la actividad de la emisión.',
  };
}
