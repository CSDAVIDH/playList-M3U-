import 'server-only';

import { createHash } from 'node:crypto';
import { parseJsonChannel } from '../../modules/catalog/jsonChannel';

export type CatalogKind = 'tv' | 'radio';
export type CatalogRecord = {
  ordinal: number;
  legacyId: string;
  kind: CatalogKind;
  name: string;
  country: string | null;
  group: string | null;
  mainUrl: string;
  primarySource: { sourceId: string; originalId: string | null };
  alternatives: { url: string; sourceIds: string[] }[];
  provenance: { sourceId: string; originalId: string | null }[];
  original: unknown;
};
export type CatalogConflict = {
  type: 'legacy_id' | 'source_identifier' | 'shared_url' | 'similar_name' | 'digest_collision';
  ordinals: number[];
};
export type CatalogPlan = {
  kind: CatalogKind;
  records: CatalogRecord[];
  conflicts: CatalogConflict[];
};

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('El catálogo contiene un objeto inválido.');
  }
  return value as Record<string, unknown>;
}

function normalizedName(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es')
    .replace(/[._-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function groups(entries: { key: string; ordinal: number }[], type: CatalogConflict['type']): CatalogConflict[] {
  const grouped = new Map<string, Set<number>>();
  for (const { key, ordinal } of entries) {
    const members = grouped.get(key) || new Set<number>();
    members.add(ordinal);
    grouped.set(key, members);
  }
  return [...grouped.values()].filter(members => members.size > 1)
    .map(members => ({ type, ordinals: [...members].sort((a, b) => a - b) }));
}

export function detectDigestCollisions(entries: { digest: string; url: string; ordinal: number }[]): CatalogConflict[] {
  const byDigest = new Map<string, { urls: Set<string>; ordinals: Set<number> }>();
  for (const entry of entries) {
    const group = byDigest.get(entry.digest) || { urls: new Set<string>(), ordinals: new Set<number>() };
    group.urls.add(entry.url);
    group.ordinals.add(entry.ordinal);
    byDigest.set(entry.digest, group);
  }
  return [...byDigest.values()].filter(group => group.urls.size > 1)
    .map(group => ({ type: 'digest_collision', ordinals: [...group.ordinals].sort((a, b) => a - b) }));
}

export function prepareCatalog(bytes: Uint8Array): CatalogPlan {
  if (!bytes.length || bytes.length > 5 * 1024 * 1024) throw new Error('El catálogo supera el límite permitido o está vacío.');
  let raw: unknown;
  try { raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new Error('El catálogo no es JSON UTF-8 válido.'); }
  const root = object(raw);
  if (root.version !== 1 || (root.type !== 'live_tv' && root.type !== 'radio') ||
      !Array.isArray(root.records) || root.records.length > 4000) {
    throw new Error('El catálogo debe ser de TV o radio y tener un formato compatible.');
  }
  const kind: CatalogKind = root.type === 'live_tv' ? 'tv' : 'radio';
  const records = root.records.map((item, ordinal): CatalogRecord => {
    const original = object(item);
    if (original.type !== root.type || typeof original.id !== 'string') {
      throw new Error(`El registro ${ordinal + 1} tiene tipo o identificador inválido.`);
    }
    const channel = parseJsonChannel(item);
    const rawSource = object(original.source);
    if (typeof rawSource.id !== 'string') throw new Error(`El registro ${ordinal + 1} no tiene fuente válida.`);
    const primarySource = { sourceId: rawSource.id, originalId: typeof rawSource.originalId === 'string' ? rawSource.originalId : null };
    const alternatives = Array.isArray(original.streamAlternatives)
      ? original.streamAlternatives.map(value => {
        const alternative = object(value);
        if (typeof alternative.url !== 'string' || !Array.isArray(alternative.sourceIds)) {
          throw new Error(`El registro ${ordinal + 1} contiene una alternativa inválida.`);
        }
        const sourceIds = alternative.sourceIds.map(sourceId => {
          if (typeof sourceId !== 'string') throw new Error(`El registro ${ordinal + 1} contiene una fuente inválida.`);
          return sourceId;
        });
        return { url: alternative.url, sourceIds };
      })
      : [{ url: channel.streamUrl, sourceIds: [primarySource.sourceId] }];
    const provenance = Array.isArray(original.provenance)
      ? original.provenance.map(value => {
        const claim = object(value);
        if (typeof claim.sourceId !== 'string') throw new Error(`El registro ${ordinal + 1} contiene procedencia inválida.`);
        return { sourceId: claim.sourceId, originalId: typeof claim.originalId === 'string' ? claim.originalId : null };
      })
      : [];
    return {
      ordinal, legacyId: original.id, kind, name: channel.name, country: channel.country,
      group: channel.category, mainUrl: channel.streamUrl, primarySource, alternatives, provenance, original: item,
    };
  });
  const urlEntries = records.flatMap(record => record.alternatives.map(({ url }) => ({ url, ordinal: record.ordinal })));
  const conflictList = [
    ...groups(records.map(record => ({ key: record.legacyId, ordinal: record.ordinal })), 'legacy_id'),
    ...groups(records.flatMap(record => [record.primarySource, ...record.provenance]
      .filter(claim => claim.originalId !== null)
      .map(claim => ({ key: JSON.stringify([claim.sourceId, claim.originalId]), ordinal: record.ordinal }))), 'source_identifier'),
    ...groups(urlEntries.map(entry => ({ key: entry.url, ordinal: entry.ordinal })), 'shared_url'),
    ...groups(records.map(record => ({
      key: JSON.stringify([normalizedName(record.name), record.country, record.group && normalizedName(record.group)]),
      ordinal: record.ordinal,
    })), 'similar_name'),
    ...detectDigestCollisions(urlEntries.map(entry => ({
      ...entry, digest: createHash('sha256').update(entry.url).digest('hex'),
    }))),
  ];
  return { kind, records, conflicts: conflictList };
}
