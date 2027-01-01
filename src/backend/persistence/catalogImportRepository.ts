import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Sql, TransactionSql } from 'postgres';
import { parseJsonChannel } from '../../modules/catalog/jsonChannel';
import { prepareCatalog } from './catalogReconciliation';
import { CatalogStagingRepository } from './catalogStagingRepository';
import { sanitizedPostgresError } from './postgresRepositoryError';

const keys = {
  tv: 'f4ce1924-e4c0-457c-849a-0427b585a001',
  radio: 'f4ce1924-e4c0-457c-849a-0427b585a002',
} as const;

export class CatalogImportError extends Error {}

async function source(tx: TransactionSql, key: string, scope: 'tv' | 'radio' | null): Promise<string> {
  const found = await tx<{ id: string; content_scope: string | null }[]>`
    SELECT id,content_scope FROM sources WHERE legacy_key=${key}`;
  if (found.length > 1 || (found.length && scope && found[0].content_scope !== scope)) {
    throw new CatalogImportError('La fuente existente no corresponde al catálogo.');
  }
  if (found.length) return found[0].id;
  const id = randomUUID();
  await tx`INSERT INTO sources (id,legacy_key,format,content_scope,enabled,created_at,updated_at)
    VALUES (${id},${key},${scope ? 'json' : null},${scope},false,now(),now())`;
  return id;
}

async function stream(tx: TransactionSql, url: string): Promise<string> {
  const digest = createHash('sha256').update(url).digest();
  const found = await tx<{ id: string }[]>`SELECT id FROM stream_urls
    WHERE normalization_version='exact-v1' AND normalized_digest=${digest} AND normalized_url=${url}`;
  if (found.length > 1) throw new CatalogImportError('La identidad de una dirección es ambigua.');
  if (found.length) return found[0].id;
  const id = randomUUID();
  await tx`INSERT INTO stream_urls
    (id,original_url,normalized_url,normalization_version,normalized_digest,protocol,created_at,updated_at)
    VALUES (${id},${url},${url},'exact-v1',${digest},${new URL(url).protocol.slice(0, -1)},now(),now())`;
  return id;
}

export class CatalogImportRepository {
  constructor(private readonly sql: Sql) {}

  async import(bytes: Uint8Array): Promise<{ kind: 'tv' | 'radio'; count: number; created: boolean }> {
    const plan = prepareCatalog(bytes);
    const sourceKey = `m3ua:original-json:${plan.kind}`;
    try {
      const sourceId = await this.sql.begin(async tx => {
        await tx`SELECT pg_advisory_xact_lock(hashtextextended('m3ua-original-json-import', 0))`;
        return source(tx, sourceKey, plan.kind);
      });
      const staging = new CatalogStagingRepository(this.sql);
      const imported = await staging.begin(sourceId, keys[plan.kind], bytes);
      const [current] = await this.sql<{ state: string }[]>`SELECT state FROM imports WHERE id=${imported.id}`;
      if (!current) throw new CatalogImportError('No se encontró la importación.');
      if (current.state !== 'committed') {
        const batch = await staging.stageBatch(imported.id, 4000);
        if (!batch.ready || batch.total !== plan.records.length) throw new CatalogImportError('El staging está incompleto.');
      }

      const created = await this.sql.begin(async tx => {
        await tx`SELECT pg_advisory_xact_lock(hashtextextended('m3ua-original-json-import', 0))`;
        const [entry] = await tx<{ state: string }[]>`SELECT state FROM imports WHERE id=${imported.id} FOR UPDATE`;
        const records = await tx<{ id: string; ordinal: number; payload: unknown; station_id: string | null }[]>`
          SELECT id,ordinal::integer,payload,station_id FROM import_records WHERE import_id=${imported.id} ORDER BY ordinal`;
        if (!entry || records.length !== plan.records.length || records.some((record, index) =>
          record.ordinal !== index || !isDeepStrictEqual(record.payload, plan.records[index].original))) {
          throw new CatalogImportError('El staging no coincide con el respaldo.');
        }
        if (entry.state === 'committed') {
          if (records.some(record => !record.station_id)) throw new CatalogImportError('La importación confirmada está incompleta.');
          return false;
        }
        if (entry.state !== 'ready' || records.some(record => record.station_id)) {
          throw new CatalogImportError('La importación no está lista para incorporarse.');
        }
        const legacyIds = new Set<string>();
        for (const record of plan.records) {
          if (legacyIds.has(record.legacyId)) throw new CatalogImportError('Hay identificadores legados repetidos; requieren conciliación.');
          legacyIds.add(record.legacyId);
        }
        const sourceIds = new Map<string, string>();
        for (const record of plan.records) {
          for (const key of [record.primarySource.sourceId, ...record.provenance.map(item => item.sourceId),
            ...record.alternatives.flatMap(item => item.sourceIds)]) {
            if (!sourceIds.has(key)) sourceIds.set(key, await source(tx, key, null));
          }
        }
        for (const record of plan.records) {
          const parsed = parseJsonChannel(record.original);
          const namespace = `original-json:${plan.kind}`;
          const identifierDigest = createHash('sha256').update(record.legacyId).digest();
          const existing = await tx<{ id: string }[]>`SELECT id FROM station_identifiers
            WHERE namespace=${namespace} AND identity_kind='legacy_id'
              AND identifier_digest=${identifierDigest} AND identifier=${record.legacyId}`;
          if (existing.length) throw new CatalogImportError('Un identificador ya existe fuera de esta importación; requiere conciliación.');
          const stationId = randomUUID();
          const nameSearch = parsed.name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es');
          const sortKey = Buffer.from(nameSearch);
          await tx`INSERT INTO stations
            (id,kind,name,name_search,sort_key,sort_prefix,country,category,logo_url,language,group_name,epg_id,
             enabled,status,geography_key,geography_version,last_checked_at,last_successful_check_at,last_played_at,
             consecutive_failures,consecutive_unreachable_checks,created_at,updated_at)
            VALUES (${stationId},${plan.kind},${parsed.name},${nameSearch},${sortKey},${sortKey.subarray(0, 256)},
              ${parsed.country},${parsed.category},${parsed.logo},${parsed.language},${parsed.category},${parsed.epgId},
              false,'pending',${parsed.country || 'VARIED'},'1',${parsed.lastChecked},${parsed.lastSuccessfulCheck},
              ${parsed.lastPlayedAt},${parsed.consecutiveFailures},${parsed.consecutiveUnreachableChecks},now(),now())`;
          await tx`INSERT INTO station_identifiers (id,station_id,namespace,identifier,identifier_digest,identity_kind,verified,created_at)
            VALUES (${randomUUID()},${stationId},${namespace},${record.legacyId},${identifierDigest},'legacy_id',false,now())`;
          const allSourceKeys = new Set([record.primarySource.sourceId, ...record.provenance.map(item => item.sourceId),
            ...record.alternatives.flatMap(item => item.sourceIds)]);
          for (const key of allSourceKeys) {
            const id = sourceIds.get(key);
            if (!id) throw new CatalogImportError('Falta una fuente de procedencia.');
            await tx`INSERT INTO station_sources (station_id,source_id,created_at) VALUES (${stationId},${id},now())`;
          }
          const importRecordId = records[record.ordinal].id;
          const claims = [record.primarySource, ...record.provenance];
          for (const [ordinal, claim] of claims.entries()) {
            const id = sourceIds.get(claim.sourceId);
            if (!id) throw new CatalogImportError('Falta una fuente de procedencia.');
            await tx`INSERT INTO provenance_claims (id,station_id,source_id,original_id,import_record_id,claim_ordinal,origin,created_at)
              VALUES (${randomUUID()},${stationId},${id},${claim.originalId},${importRecordId},${ordinal},'json',now())`;
          }
          for (const [index, alternative] of record.alternatives.entries()) {
            const streamId = await stream(tx, alternative.url);
            await tx`INSERT INTO station_streams (station_id,stream_url_id,preference_order,is_primary,enabled,created_at,updated_at)
              VALUES (${stationId},${streamId},${index},${index === 0},false,now(),now())`;
            for (const key of new Set(alternative.sourceIds)) {
              const id = sourceIds.get(key);
              if (!id) throw new CatalogImportError('Falta una fuente de alternativa.');
              await tx`INSERT INTO station_stream_provenance
                (id,station_id,stream_url_id,source_id,import_record_id,original_url,basis,created_at)
                VALUES (${randomUUID()},${stationId},${streamId},${id},${importRecordId},${alternative.url},'declared_alternative',now())`;
            }
          }
          await tx`UPDATE import_records SET station_id=${stationId},
            outcome=CASE WHEN outcome='staged' THEN 'accepted' ELSE outcome END WHERE id=${importRecordId}`;
        }
        await tx`UPDATE imports SET state='committed',new_count=${records.length},finished_at=now() WHERE id=${imported.id}`;
        return true;
      });
      return { kind: plan.kind, count: plan.records.length, created };
    } catch (error) {
      if (error instanceof CatalogImportError) throw error;
      const message = sanitizedPostgresError(error);
      if (message) throw new CatalogImportError(message);
      throw error;
    }
  }
}
