import 'server-only';

import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { sourceRegistry } from '../../modules/tv/tvSources';
import type { StagingEntry, StagingPage } from '../../shared/types/stagingInventory';
import { openStaging, privatePath } from './stagingDatabase';
import { readRecoveredEntries, safePublicStream } from './recoveredCatalog';
import { auditRecoveredEntry } from './checkRecoveredStream';

const pageSize = 100;
function filters(params: URLSearchParams) {
  const source = params.get('source') || '';
  const type = params.get('type') || '';
  const status = params.get('status') || '';
  const country = params.get('country') || '';
  const category = params.get('category') || '';
  const search = params.get('search') || '';
  const offsetText = params.get('offset') || '0';
  if (source.length > 200 || country.length > 100 || category.length > 200 || search.length > 200 ||
      (type && !['tv', 'radio', 'undetermined'].includes(type)) ||
      (status && !['active', 'inactive', 'pending'].includes(status)) ||
      !/^\d{1,7}$/.test(offsetText)) throw new Error('Filtros inválidos.');
  return { source, type, status, country, category, search, offset: Number(offsetText) };
}

export async function refreshStagingSource(sourceId: string) {
  const allowed = sourceRegistry.some(source => source.id === sourceId && source.kind !== 'vod' &&
    (source.scope === 'live' || source.scope === 'special')) ||
    ['provided-chile', 'provided-iptvorg-home', 'provided-latam'].includes(sourceId);
  if (!allowed) throw new Error('La fuente no está configurada.');
  const staging = privatePath(process.env.M3UA_SOURCE_STAGING_FILE, true);
  const historical = privatePath(process.env.M3UA_SOURCE_HISTORY_FILE, false);
  const database = openStaging(true);
  let lastAttempt: number;
  try {
    if (!database.prepare('SELECT 1 FROM sources WHERE id=?').get(sourceId)) throw new Error('La fuente no está en el inventario.');
    const last = database.prepare('SELECT coalesce(max(rowid),0) AS id FROM snapshot_attempts WHERE source_id=?')
      .get(sourceId) as { id: number };
    lastAttempt = last.id;
  } finally { database.close(); }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [join(process.cwd(), 'scripts/audit-source-snapshots.cjs'),
      staging, historical, `--refresh=${sourceId}`], { stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0 && !signal) resolve();
      else reject(new Error('La consulta de la fuente no se pudo completar.'));
    });
  });
  const updated = openStaging(true);
  try {
    const results = updated.prepare(`SELECT checked_at AS checkedAt,outcome,status,parsed_entries AS entries
      FROM snapshot_attempts WHERE source_id=? AND rowid>? ORDER BY rowid`).all(sourceId, lastAttempt);
    if (results.length !== 1) throw new Error('No se pudo identificar la captura guardada.');
    return results[0];
  } finally { updated.close(); }
}

export function readStaging(params: URLSearchParams): StagingPage {
  const query = filters(params);
  const normalize = (value: string) => value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const db = openStaging(true);
  try {
    type Evidence = { source_id: string; ordinal: number; snapshot: string | null; checked_at: string;
      outcome: string; status: number | null; format_identified: number; manifest_valid: number; segment_accessible: number };
    const checks: Evidence[] = [];
    for (const [table, snapshot] of [['phase61_stream_attempts', 'NULL'], ['phase62_stream_attempts', 'snapshot_checked_at']] as const) {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) {
        checks.push(...db.prepare(`SELECT source_id,ordinal,${snapshot} AS snapshot,checked_at,outcome,status,
          format_identified,manifest_valid,segment_accessible FROM ${table}`).all() as Evidence[]);
      }
    }
    const latest = new Map<string, Evidence>();
    for (const check of checks) {
      const key = JSON.stringify([check.source_id, check.snapshot, check.ordinal]);
      const previous = latest.get(key);
      if (!previous || previous.checked_at < check.checked_at) latest.set(key, check);
    }
    const entries = readRecoveredEntries().map<StagingEntry>(entry => {
      const check = latest.get(JSON.stringify([entry.sourceId, entry.snapshot, entry.ordinal]));
      return {
        sourceId: entry.sourceId, ordinal: entry.ordinal, snapshot: entry.snapshot, name: entry.name,
        country: entry.country, category: entry.category, identifier: entry.identifier, language: entry.language,
        type: entry.type, confidence: entry.confidence, status: 'pending',
        lastCheck: check ? { checkedAt: check.checked_at, outcome: check.outcome, httpStatus: check.status,
          formatIdentified: !!check.format_identified, manifestValid: !!check.manifest_valid,
          segmentAccessible: !!check.segment_accessible } : null,
      };
    }).filter(entry =>
      (!query.source || entry.sourceId === query.source) && (!query.type || entry.type === query.type) &&
      (!query.status || entry.status === query.status) && (!query.country || entry.country === query.country) &&
      (!query.category || entry.category === query.category) && normalize(entry.name).includes(normalize(query.search)));
    entries.sort((a, b) => a.name.localeCompare(b.name, 'es') || a.sourceId.localeCompare(b.sourceId) || a.ordinal - b.ordinal);
    const sources = db.prepare('SELECT id,name FROM sources ORDER BY name').all() as { id: string; name: string }[];
    return { entries: entries.slice(query.offset, query.offset + pageSize), total: entries.length, offset: query.offset, sources };
  } finally { db.close(); }
}

export function readStagingAlternatives(sourceId: string, ordinal: number, snapshot: string | null = null): string[] {
  if (!sourceId || sourceId.length > 200 || !Number.isSafeInteger(ordinal) || ordinal < 0) {
    throw new Error('Registro inválido.');
  }
  const entries = readRecoveredEntries();
  const entry = entries.find(item => item.sourceId === sourceId && item.ordinal === ordinal && item.snapshot === snapshot);
  if (!entry) throw new Error('Registro no encontrado.');
  const identifier = entry.identifier?.trim().toLowerCase();
  if (!identifier) return [];
  return [...new Set(entries.filter(item => item.identifier?.trim().toLowerCase() === identifier &&
    item.url !== entry.url && safePublicStream(item.url)).map(item => item.url))];
}

export async function checkStagingEntry(sourceId: string, ordinal: number, snapshot: string | null = null) {
  if (!sourceId || sourceId.length > 200 || !Number.isSafeInteger(ordinal) || ordinal < 0) {
    throw new Error('Registro inválido.');
  }
  const entry = readRecoveredEntries().find(item =>
    item.sourceId === sourceId && item.ordinal === ordinal && item.snapshot === snapshot && item.type !== 'undetermined');
  if (!entry) throw new Error('Registro no encontrado o sin clasificación suficiente.');
  const result = await auditRecoveredEntry(entry);
  return { checkedAt: result.checkedAt, outcome: result.outcome, status: result.initialStatus };
}
