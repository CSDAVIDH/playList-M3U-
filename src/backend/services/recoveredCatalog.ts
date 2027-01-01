import 'server-only';

import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { admissibleTarget } from './auditTarget';
import { openStaging } from './stagingDatabase';
import { isPublicUrl } from './publicUrl';
import { parseM3U } from '../../modules/catalog/parseM3U';
import type { PublicStation } from '../../shared/types/publicStation';

type Media = 'tv' | 'radio' | 'undetermined';
export type RecoveredEntry = {
  sourceId: string; ordinal: number; snapshot: string | null;
  name: string; url: string; country: string | null; category: string | null;
  logo: string | null; language: string | null; identifier: string | null; type: Media;
  confidence: 'high' | 'medium' | 'low';
};
type Row = {
  source_id: string; ordinal: number; name: string; original_url: string;
  country: string | null; group_name: string | null; logo: string | null;
  tvg_id: string | null; metadata: string;
};

function normalized(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

export function classifySourceEntry(sourceId: string, group: string | null, attributes: Record<string, unknown>): Media {
  const explicit = new Set<Media>();
  if (String(attributes.radio || '').toLowerCase().trim() === 'true') explicit.add('radio');
  for (const key of ['type', 'media-type', 'tvg-type']) {
    const type = normalized(String(attributes[key] || '').trim());
    if (['tv', 'television'].includes(type)) explicit.add('tv');
    if (type === 'radio') explicit.add('radio');
  }
  const text = normalized(group || '');
  const radio = /(?:^|[^a-z0-9])(?:radio|radios|emisoras)(?:$|[^a-z0-9])/.test(text);
  const tv = /(?:^|[^a-z0-9])(?:tv|television|televisao)(?:$|[^a-z0-9])/.test(text);
  if (radio) explicit.add('radio');
  if (tv) explicit.add('tv');
  if (sourceId === 'tdt-radio') explicit.add('radio');
  if (sourceId === 'tdt-tv' || sourceId === 'tdt-tv-mpd') explicit.add('tv');
  return explicit.size === 1 ? [...explicit][0] : 'undetermined';
}

export function safePublicStream(url: string): boolean {
  if (!isPublicUrl(url) || !admissibleTarget(url)) return false;
  const hostname = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return !isIP(hostname) && hostname !== 'localhost' &&
    !['.localhost', '.local', '.internal'].some(suffix => hostname.endsWith(suffix));
}

export function readRecoveredEntries(): RecoveredEntry[] {
  const db = openStaging(true);
  try {
    const snapshots = db.prepare(`SELECT source_id,checked_at,content_hash,parsed_entries,body FROM snapshots
      WHERE outcome IN ('valid','manual_reference') AND content_hash IS NOT NULL`).all() as
      { source_id: string; checked_at: string; content_hash: string; parsed_entries: number; body: Uint8Array }[];
    const chosen = new Map(snapshots.map(snapshot => [snapshot.source_id, { ...snapshot, attempt: false, stored: -1 }]));
    const attempts = db.prepare(`SELECT a.source_id,a.checked_at,a.content_hash,a.parsed_entries,a.body,
      (SELECT count(*) FROM snapshot_attempt_entries e WHERE e.source_id=a.source_id AND e.checked_at=a.checked_at) AS stored
      FROM snapshot_attempts a WHERE a.outcome IN ('valid','manual_reference') AND a.content_hash IS NOT NULL
      ORDER BY a.checked_at`).all() as
      { source_id: string; checked_at: string; content_hash: string; parsed_entries: number; body: Uint8Array; stored: number }[];
    for (const attempt of attempts) {
      if (attempt.stored && attempt.stored !== attempt.parsed_entries) throw new Error('La captura adicional está incompleta.');
      const current = chosen.get(attempt.source_id);
      if (current && (attempt.checked_at <= current.checked_at || attempt.content_hash === current.content_hash)) continue;
      chosen.set(attempt.source_id, { ...attempt, attempt: true });
    }
    const original = db.prepare('SELECT * FROM entries WHERE source_id=? ORDER BY ordinal');
    const refreshed = db.prepare('SELECT * FROM snapshot_attempt_entries WHERE source_id=? AND checked_at=? ORDER BY ordinal');
    const sources = new Map((db.prepare('SELECT id,country FROM sources').all() as { id: string; country: string | null }[])
      .map(source => [source.id, source.country]));
    const entries: RecoveredEntry[] = [];
    for (const snapshot of chosen.values()) {
      if (!snapshot.body || createHash('sha256').update(snapshot.body).digest('hex') !== snapshot.content_hash) {
        throw new Error('La huella de la captura no coincide.');
      }
      const rows: Row[] = snapshot.attempt && !snapshot.stored && snapshot.parsed_entries
        ? parseM3U(new TextDecoder('utf-8', { fatal: true }).decode(snapshot.body),
          sources.get(snapshot.source_id) || undefined, true).map((channel, ordinal) => ({
          source_id: snapshot.source_id, ordinal, name: channel.name, original_url: channel.url,
          country: channel.countries?.join(',') || null, group_name: channel.groupTitle || null,
          logo: channel.tvgLogo || null, tvg_id: channel.tvgId || null,
          metadata: JSON.stringify(channel.m3uMetadata || {}),
        }))
        : (snapshot.attempt ? refreshed.all(snapshot.source_id, snapshot.checked_at) :
          original.all(snapshot.source_id)) as Row[];
      if (rows.length !== snapshot.parsed_entries) throw new Error('La captura no coincide con sus entradas.');
      for (const row of rows) {
        const metadata: unknown = JSON.parse(row.metadata);
        if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('Metadatos de captura inválidos.');
        const raw = (metadata as { attributes?: unknown }).attributes;
        const attributes = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
        const type = classifySourceEntry(row.source_id, row.group_name, attributes);
        entries.push({
          sourceId: row.source_id, ordinal: row.ordinal, snapshot: snapshot.attempt ? snapshot.checked_at : null,
          name: row.name, url: row.original_url, country: row.country, category: row.group_name,
          logo: row.logo, identifier: row.tvg_id,
          language: typeof attributes['tvg-language'] === 'string' ? attributes['tvg-language'] : null,
          type, confidence: type === 'undetermined' ? 'low' :
            ['tdt-radio', 'tdt-tv', 'tdt-tv-mpd'].includes(row.source_id) ||
              ['radio', 'type', 'media-type', 'tvg-type'].some(key => attributes[key] !== undefined) ? 'high' : 'medium',
        });
      }
    }
    const typesByIdentity = new Map<string, Set<Media>>();
    for (const entry of entries) {
      const identifier = entry.identifier?.trim().toLowerCase();
      if (entry.type === 'undetermined' || !identifier) continue;
      const key = `${entry.url}\n${identifier}`;
      const types = typesByIdentity.get(key) || new Set<Media>();
      types.add(entry.type);
      typesByIdentity.set(key, types);
    }
    return entries.map(entry => {
      const identifier = entry.identifier?.trim().toLowerCase();
      const types = identifier ? typesByIdentity.get(`${entry.url}\n${identifier}`) : undefined;
      if (entry.type !== 'undetermined' || types?.size !== 1) return entry;
      const type = [...types][0];
      return { ...entry, type, confidence: 'medium' };
    });
  } finally { db.close(); }
}

export function recoveredPublicStations(entries: RecoveredEntry[], selected?: readonly string[]): PublicStation[] {
  const allowed = selected === undefined ? null : new Set(selected);
  const seen = new Set<string>();
  return entries.flatMap(entry => {
    if (entry.type === 'undetermined' || (allowed && !allowed.has(entry.sourceId)) || !safePublicStream(entry.url)) return [];
    const key = `${entry.type}\n${entry.url}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{
      name: entry.name, type: entry.type, country: entry.country, language: entry.language,
      logo: entry.logo && safePublicStream(entry.logo) ? entry.logo : null,
      category: entry.category, streamUrl: entry.url,
    }];
  });
}

export function recoveredId(type: 'tv' | 'radio', url: string): string {
  return createHash('sha256').update(`${type}\n${url}`).digest('hex');
}
