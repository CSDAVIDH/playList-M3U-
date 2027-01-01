import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, openSync, closeSync, readFileSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { getRemote } from '../src/backend/integrations/remote';
import { admissibleTarget } from '../src/backend/services/auditTarget';
import { parseM3U } from '../src/modules/catalog/parseM3U';
import { sourceRegistry } from '../src/modules/tv/tvSources';

export { admissibleTarget } from '../src/backend/services/auditTarget';

type Source = {
  id: string; name: string; url: string | null; kind: string; scope: string;
  enabled: boolean | null; country?: string | null; file?: string; manual?: boolean;
};

const extra: Source[] = [
  { id: 'provided-chile', name: 'IPTV Chile', url: 'https://orieus-lesauce.github.io/iptv-chile/CL.m3u', kind: 'tv', scope: 'provided', enabled: null },
  { id: 'provided-iptvorg-home', name: 'IPTV-org directorio', url: 'https://iptv-org.github.io/iptv/', kind: 'tv', scope: 'provided', enabled: null },
  { id: 'provided-latam', name: 'M3U.CL LATAM', url: 'https://m3u.cl/lista/LATAM.m3u', kind: 'tv', scope: 'provided', enabled: null },
  { id: 'backup-original', name: 'Respaldo original', url: null, kind: 'tv', scope: 'backup', enabled: null, file: 'public/iptvlegal.m3u' },
  { id: 'backup-added', name: 'Respaldo adicional', url: null, kind: 'tv', scope: 'backup', enabled: null, file: 'public/Nueva carpeta/iptvlegal.m3u' },
];

export function sourceInventory(): Source[] {
  return [
    ...sourceRegistry.filter(source => source.kind !== 'vod' && (source.scope === 'live' || source.scope === 'special'))
      .map(source => ({
        id: source.id, name: source.name, url: source.url, kind: source.kind, scope: source.scope,
        enabled: source.enabledByDefault, country: source.country, manual: source.id === 'manual',
      })),
    ...extra,
  ];
}

export function normalizeUrl(value: string): string {
  const url = new URL(value);
  url.hash = '';
  return url.href;
}

export function validPlaylist(status: number, body: Buffer, truncated: boolean, contentRange: string | undefined): string | null {
  if ((status !== 200 && status !== 206) || truncated ||
      (status === 206 && contentRange !== `bytes 0-${body.length - 1}/${body.length}`)) return null;
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(body).replace(/^\uFEFF/, ''); }
  catch { return null; }
  if (!text.trimStart().startsWith('#EXTM3U') || /^#EXT-X-(?:STREAM-INF|TARGETDURATION|MEDIA-SEQUENCE):/m.test(text)) return null;
  return text;
}

function hash(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function privateDatabase(path: string): DatabaseSync {
  try { closeSync(openSync(path, 'wx', 0o600)); }
  catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')) throw error;
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
      throw new Error('El archivo de auditoría existente no es privado o no pertenece al usuario.');
    }
  }
  chmodSync(path, 0o600);
  return new DatabaseSync(path);
}

export function initialize(db: DatabaseSync): void {
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS audit_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sources (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT, kind TEXT NOT NULL,
      scope TEXT NOT NULL, enabled INTEGER, country TEXT
    );
    CREATE TABLE IF NOT EXISTS snapshots (
      source_id TEXT PRIMARY KEY REFERENCES sources, checked_at TEXT NOT NULL,
      outcome TEXT NOT NULL, status INTEGER, error TEXT, duration_ms INTEGER NOT NULL,
      content_hash TEXT, previous_hash TEXT, body BLOB, raw_entries INTEGER, parsed_entries INTEGER
    );
    CREATE TABLE IF NOT EXISTS entries (
      source_id TEXT NOT NULL REFERENCES snapshots, ordinal INTEGER NOT NULL,
      name TEXT NOT NULL, original_url TEXT NOT NULL, normalized_url TEXT NOT NULL,
      url_hash TEXT NOT NULL, tvg_id TEXT, country TEXT, group_name TEXT, logo TEXT, metadata TEXT NOT NULL,
      content_type TEXT NOT NULL CHECK(content_type IN ('tv','radio','pending','unsupported')),
      PRIMARY KEY(source_id,ordinal)
    );
    CREATE INDEX IF NOT EXISTS entries_url ON entries(url_hash);
    CREATE INDEX IF NOT EXISTS entries_tvg ON entries(tvg_id);
    CREATE TABLE IF NOT EXISTS snapshot_attempts (
      source_id TEXT NOT NULL REFERENCES sources, checked_at TEXT NOT NULL,
      outcome TEXT NOT NULL, status INTEGER, error TEXT, duration_ms INTEGER NOT NULL,
      content_hash TEXT, previous_hash TEXT, body BLOB, raw_entries INTEGER, parsed_entries INTEGER,
      PRIMARY KEY(source_id,checked_at)
    );
    CREATE TABLE IF NOT EXISTS snapshot_attempt_entries (
      source_id TEXT NOT NULL, checked_at TEXT NOT NULL, ordinal INTEGER NOT NULL,
      name TEXT NOT NULL, original_url TEXT NOT NULL, normalized_url TEXT NOT NULL,
      url_hash TEXT NOT NULL, tvg_id TEXT, country TEXT, group_name TEXT, logo TEXT, metadata TEXT NOT NULL,
      content_type TEXT NOT NULL CHECK(content_type IN ('tv','radio','pending','unsupported')),
      PRIMARY KEY(source_id,checked_at,ordinal),
      FOREIGN KEY(source_id,checked_at) REFERENCES snapshot_attempts(source_id,checked_at)
    );
    CREATE TABLE IF NOT EXISTS source_redirects (
      source_id TEXT NOT NULL REFERENCES sources, checked_at TEXT NOT NULL, ordinal INTEGER NOT NULL,
      status INTEGER NOT NULL, from_url TEXT NOT NULL, to_url TEXT NOT NULL,
      PRIMARY KEY(source_id,checked_at,ordinal)
    );
    CREATE TABLE IF NOT EXISTS catalog_records (
      kind TEXT NOT NULL, ordinal INTEGER NOT NULL, legacy_id TEXT NOT NULL,
      payload TEXT NOT NULL, PRIMARY KEY(kind,ordinal)
    );
    CREATE TABLE IF NOT EXISTS catalog_urls (
      kind TEXT NOT NULL, ordinal INTEGER NOT NULL, url_ordinal INTEGER NOT NULL,
      original_url TEXT NOT NULL, normalized_url TEXT NOT NULL, url_hash TEXT NOT NULL,
      source_ids TEXT NOT NULL, PRIMARY KEY(kind,ordinal,url_ordinal),
      FOREIGN KEY(kind,ordinal) REFERENCES catalog_records(kind,ordinal)
    );
    CREATE INDEX IF NOT EXISTS catalog_urls_hash ON catalog_urls(url_hash);
  `);
  const marker = db.prepare("SELECT value FROM audit_metadata WHERE key='format'").get() as { value: string } | undefined;
  if (marker && marker.value !== 'm3ua-source-snapshots-v1') throw new Error('Formato de auditoría desconocido.');
  db.prepare("INSERT OR IGNORE INTO audit_metadata VALUES ('format','m3ua-source-snapshots-v1')").run();
}

function addCatalog(db: DatabaseSync, kind: 'tv' | 'radio', file: string): void {
  const bytes = readFileSync(file);
  const previous = db.prepare('SELECT value FROM audit_metadata WHERE key=?').get(`catalog_${kind}_sha256`) as
    { value: string } | undefined;
  if (previous) {
    if (previous.value !== hash(bytes)) throw new Error('El catálogo local cambió; use una nueva auditoría.');
    return;
  }
  const parsed = JSON.parse(bytes.toString('utf8')) as { records: Record<string, unknown>[] };
  if (!Array.isArray(parsed.records)) throw new Error('El catálogo local no tiene registros válidos.');
  const insert = db.prepare('INSERT INTO catalog_records VALUES (?,?,?,?)');
  const insertUrl = db.prepare('INSERT INTO catalog_urls VALUES (?,?,?,?,?,?,?)');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [ordinal, record] of parsed.records.entries()) {
      if (typeof record.id !== 'string' || typeof record.streamUrl !== 'string') throw new Error('Registro local inválido.');
      const source = record.source as { id?: unknown };
      const alternatives = Array.isArray(record.streamAlternatives) ? record.streamAlternatives :
        [{ url: record.streamUrl, sourceIds: [source?.id] }];
      insert.run(kind, ordinal, record.id, JSON.stringify(record));
      for (const [index, item] of alternatives.entries()) {
        if (!item || typeof item.url !== 'string' || !Array.isArray(item.sourceIds)) throw new Error('Alternativa local inválida.');
        const normalized = normalizeUrl(item.url);
        insertUrl.run(kind, ordinal, index, item.url, normalized, hash(normalized), JSON.stringify(item.sourceIds));
      }
    }
    db.prepare('INSERT INTO audit_metadata VALUES (?,?)').run(`catalog_${kind}_sha256`, hash(bytes));
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

type Classification = { type: 'tv' | 'radio' | 'pending' | 'unsupported'; reason: string };
const { classifyEntry } = require(resolve('scripts/classify-iptv-audit.cjs')) as {
  classifyEntry: (entry: { name: string; tvg_id?: string; group_name?: string }) => Classification;
};

function catalogProvenanceSources(db: DatabaseSync, known: Source[]): Source[] {
  const knownIds = new Set(known.map(source => source.id));
  const missing = new Map<string, Set<string>>();
  const records = db.prepare('SELECT kind,payload FROM catalog_records').all() as { kind: string; payload: string }[];
  for (const record of records) {
    const item = JSON.parse(record.payload) as {
      source?: { id?: unknown }; provenance?: { sourceId?: unknown }[];
      streamAlternatives?: { sourceIds?: unknown[] }[];
    };
    const ids = [item.source?.id, ...(item.provenance || []).map(value => value.sourceId),
      ...(item.streamAlternatives || []).flatMap(value => value.sourceIds || [])];
    for (const id of ids) {
      if (typeof id !== 'string' || !id || knownIds.has(id)) continue;
      const kinds = missing.get(id) || new Set<string>();
      kinds.add(record.kind);
      missing.set(id, kinds);
    }
  }
  return [...missing].map(([id, kinds]) => ({
    id, name: 'Procedencia sin configuración', url: null,
    kind: kinds.size > 1 ? 'mixed' : [...kinds][0], scope: 'catalog_provenance', enabled: null,
  }));
}

export async function capture(
  db: DatabaseSync, history: DatabaseSync, source: Source, blockedHosts: Set<string>, retryRedirects: boolean,
  refresh = false, get: typeof getRemote = getRemote,
): Promise<boolean> {
  const prior = db.prepare('SELECT error FROM snapshots WHERE source_id=?').get(source.id) as { error: string | null } | undefined;
  if (prior && !refresh && !(retryRedirects && prior.error === 'redirect_deferred')) return false;
  const started = Date.now();
  let outcome = 'error', status: number | null = null, error: string | null = null;
  let requested = false;
  let body: Buffer | null = null, text: string | null = null;
  const redirects: { status: number; from: string; to: string }[] = [];
  try {
    if (source.manual) {
      body = Buffer.from('#EXTM3U\n#EXTINF:-1 tvg-country="BO",RTP Bolivia\nhttps://rtp.noxun.net/hls720/stream3.m3u8\n');
      text = validPlaylist(200, body, false, undefined);
      outcome = text ? 'manual_reference' : 'invalid';
    } else if (source.file) {
      body = readFileSync(source.file);
      text = validPlaylist(200, body, false, undefined);
      outcome = text ? 'valid' : 'invalid';
    } else if (source.url) {
      if (!admissibleTarget(source.url)) throw new Error('URL aplazada por parámetros o política de seguridad.');
      const host = new URL(source.url).hostname;
      if (blockedHosts.has(host)) { outcome = 'deferred'; error = 'Origen aplazado por rechazo previo.'; }
      else {
        requested = true;
        const response = await get(source.url, AbortSignal.timeout(15000), 8 * 1024 * 1024, undefined, 0,
          undefined, undefined, { connectTimeoutMs: 5000, honorRetryAfter: true, onRedirect: (code, from, to) => {
            if (!admissibleTarget(to)) throw new Error('redirect_deferred');
            redirects.push({ status: code, from, to });
            if (blockedHosts.has(new URL(to).hostname)) throw new Error('host_deferred');
          } });
        status = response.status;
        body = response.body;
        text = validPlaylist(status, body, !!response.truncated,
          typeof response.headers?.['content-range'] === 'string' ? response.headers['content-range'] : undefined);
        outcome = text ? 'valid' : status === 200 || status === 206 ? 'invalid_or_incomplete' : 'http_error';
        if ([401, 403, 429, 503].includes(status)) blockedHosts.add(new URL(response.url).hostname);
      }
    } else { outcome = 'deferred'; error = 'Fuente sin dirección ni respaldo disponible.'; }
  } catch (reason) {
    error = reason instanceof Error && ['Demasiadas redirecciones', 'redirect_deferred'].includes(reason.message) ? 'redirect_deferred' :
      reason instanceof Error && reason.message === 'host_deferred' ? 'host_deferred' :
      reason && typeof reason === 'object' && 'code' in reason && typeof reason.code === 'string' &&
      /^[A-Z0-9_]{1,30}$/.test(reason.code) ? reason.code : 'request_failed';
  }
  const previous = history.prepare('SELECT content_hash FROM sources WHERE id=?').get(source.id) as { content_hash: string | null } | undefined;
  const channels = text ? parseM3U(text, source.country || undefined, true) : [];
  const rawEntries = text ? (text.match(/^\s*#EXTINF(?::|\b)/gmi) || []).length : null;
  const checkedAt = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    const append = refresh || !!prior;
    if (append) {
      db.prepare('INSERT INTO snapshot_attempts VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(source.id, checkedAt,
        outcome, status, error, Date.now() - started, body ? hash(body) : null, previous?.content_hash ?? null,
        body, rawEntries, text ? channels.length : null);
    } else {
      db.prepare('INSERT INTO snapshots VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(source.id, checkedAt,
        outcome, status, error, Date.now() - started, body ? hash(body) : null, previous?.content_hash ?? null,
        body, rawEntries, text ? channels.length : null);
    }
    const insertRedirect = db.prepare('INSERT INTO source_redirects VALUES (?,?,?,?,?,?)');
    redirects.forEach((hop, ordinal) => insertRedirect.run(source.id, checkedAt, ordinal, hop.status, hop.from, hop.to));
    const insert = db.prepare(append
      ? 'INSERT INTO snapshot_attempt_entries VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
      : 'INSERT INTO entries VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
    channels.forEach((channel, ordinal) => {
      const normalized = normalizeUrl(channel.url);
      const classification = classifyEntry({ name: channel.name, tvg_id: channel.tvgId, group_name: channel.groupTitle });
      const values = [source.id, ordinal, channel.name, channel.url, normalized, hash(normalized), channel.tvgId ?? null,
        channel.countries?.join(',') || null, channel.groupTitle ?? null, channel.tvgLogo ?? null,
        JSON.stringify({ ...channel.m3uMetadata, classificationReason: classification.reason }), classification.type] as const;
      if (append) insert.run(values[0], checkedAt, ...values.slice(1));
      else insert.run(...values);
    });
    db.exec('COMMIT');
  } catch (reason) { db.exec('ROLLBACK'); throw reason; }
  console.log(`${source.id}: ${outcome}, HTTP=${status ?? '—'}, entradas=${text ? channels.length : '—'}${error ? `, ${error}` : ''}`);
  return requested;
}

async function main(): Promise<void> {
  const option = process.argv[4];
  if (process.argv.length < 4 || process.argv.length > 5 ||
      (option && option !== '--retry-redirects' && option !== '--refresh-defaults' && !/^--refresh=[a-z0-9-]+$/.test(option))) {
    throw new Error('Uso: audit-source-snapshots <staging.sqlite> <auditoria-historica.sqlite> [--retry-redirects|--refresh-defaults|--refresh=<fuente>]');
  }
  const refresh = option === '--refresh-defaults' || !!option?.startsWith('--refresh=');
  const path = resolve(process.argv[2]);
  const historicalPath = resolve(process.argv[3]);
  if (path === historicalPath) throw new Error('El staging debe estar separado de la evidencia histórica.');
  const historicalStat = statSync(historicalPath);
  try {
    const stagingStat = statSync(path);
    if (stagingStat.dev === historicalStat.dev && stagingStat.ino === historicalStat.ino) {
      throw new Error('El staging y el histórico apuntan al mismo archivo.');
    }
  } catch (reason) {
    if (!(reason && typeof reason === 'object' && 'code' in reason && reason.code === 'ENOENT')) throw reason;
  }
  const db = privateDatabase(path);
  const history = new DatabaseSync(historicalPath, { readOnly: true });
  try {
    initialize(db);
    const manual = !refresh && db.prepare("SELECT 1 FROM snapshots WHERE source_id='manual' AND outcome='valid' AND status IS NULL").get();
    if (manual) {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare("INSERT INTO snapshot_attempts SELECT * FROM snapshots WHERE source_id='manual'").run();
        db.prepare("UPDATE snapshots SET outcome='manual_reference' WHERE source_id='manual'").run();
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
    if (!refresh) {
      addCatalog(db, 'tv', 'data/live-tv.json');
      addCatalog(db, 'radio', 'data/radio.json');
    }
    const registered = sourceInventory();
    const sources = [...registered, ...catalogProvenanceSources(db, registered)];
    const insert = db.prepare('INSERT OR IGNORE INTO sources VALUES (?,?,?,?,?,?,?)');
    for (const source of sources) {
      insert.run(source.id, source.name, source.url, source.kind, source.scope,
        source.enabled === null ? null : Number(source.enabled), source.country ?? null);
      const row = db.prepare('SELECT name,url,kind,scope,enabled,country FROM sources WHERE id=?').get(source.id) as
        { name: string; url: string | null; kind: string; scope: string; enabled: number | null; country: string | null };
      if (row.name !== source.name || row.url !== source.url || row.kind !== source.kind || row.scope !== source.scope ||
          row.enabled !== (source.enabled === null ? null : Number(source.enabled)) || row.country !== (source.country ?? null)) {
        throw new Error('La configuración de una fuente cambió; use una nueva auditoría.');
      }
    }
    const blockedHosts = new Set<string>();
    const blocked = db.prepare(`SELECT COALESCE((SELECT r.to_url FROM source_redirects r WHERE r.source_id=s.id
      AND r.checked_at=p.checked_at ORDER BY r.ordinal DESC LIMIT 1),s.url) AS url
      FROM sources s JOIN (
        SELECT source_id,checked_at,status FROM snapshots
        UNION ALL SELECT source_id,checked_at,status FROM snapshot_attempts
      ) p ON p.source_id=s.id WHERE p.status IN (401,403,429,503) AND s.url IS NOT NULL`).all() as { url: string }[];
    for (const row of blocked) blockedHosts.add(new URL(row.url).hostname);
    const selected = option === '--refresh-defaults' ? sources.filter(source => source.enabled === true) :
      option?.startsWith('--refresh=') ? registered.filter(source => source.id === option.slice('--refresh='.length)) : sources;
    if (!selected.length) throw new Error('La fuente seleccionada no está configurada.');
    for (const source of selected) {
      const requested = await capture(db, history, source, blockedHosts, option === '--retry-redirects', refresh);
      if (requested) await new Promise(resolveDelay => setTimeout(resolveDelay, 1000));
    }
    console.log(`Fuentes seleccionadas: ${selected.length}. Los catálogos y capturas previas se conservan.`);
  } finally { history.close(); db.close(); }
}

if (require.main === module) main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Falló la auditoría.');
  process.exitCode = 1;
});
