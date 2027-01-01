import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Sql } from 'postgres';
import { prepareCatalog } from './catalogReconciliation';
import type { CatalogPlan } from './catalogReconciliation';
import { sanitizedPostgresError } from './postgresRepositoryError';

const parserVersion = 'm3ua-json-staging-v1';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class CatalogStagingError extends Error {}

function assertUuid(value: string): void {
  if (!uuid.test(value)) throw new CatalogStagingError('El identificador de importación no es válido.');
}

function pendingOrdinals(plan: CatalogPlan): Set<number> {
  return new Set(plan.conflicts.flatMap(conflict => conflict.ordinals));
}

function cleanError(error: unknown): never {
  const message = sanitizedPostgresError(error);
  if (message) throw new CatalogStagingError(message);
  throw error;
}

export class CatalogStagingRepository {
  constructor(private readonly sql: Sql, private readonly schema = 'public') {}

  async begin(sourceId: string, idempotencyKey: string, bytes: Uint8Array): Promise<{ id: string; created: boolean }> {
    assertUuid(sourceId);
    assertUuid(idempotencyKey);
    const original = Buffer.from(bytes);
    const plan = prepareCatalog(original);
    const pending = pendingOrdinals(plan);
    try {
      return await this.sql.begin(async tx => {
        const sources = await tx<{ content_scope: string | null }[]>`
          SELECT content_scope FROM ${tx.identifier(this.schema, 'sources')} WHERE id=${sourceId} FOR UPDATE`;
        if (sources.length !== 1) throw new CatalogStagingError('La fuente de importación no existe.');
        if (sources[0].content_scope && sources[0].content_scope !== 'mixed' && sources[0].content_scope !== plan.kind) {
          throw new CatalogStagingError('El tipo de catálogo no corresponde a la fuente.');
        }
        const existing = await tx<{ id: string; parser_version: string; original_bytes: Uint8Array | null }[]>`
          SELECT i.id,i.parser_version,a.original_bytes FROM ${tx.identifier(this.schema, 'imports')} i
          LEFT JOIN ${tx.identifier(this.schema, 'import_artifacts')} a ON a.import_id=i.id
          WHERE i.source_id=${sourceId} AND i.idempotency_key=${idempotencyKey}`;
        if (existing.length) {
          const previous = existing[0];
          if (!previous.original_bytes || previous.parser_version !== parserVersion ||
              !Buffer.from(previous.original_bytes).equals(original)) {
            throw new CatalogStagingError('La clave de importación ya corresponde a otro contenido o versión.');
          }
          return { id: previous.id, created: false };
        }
        const id = randomUUID();
        await tx`INSERT INTO ${tx.identifier(this.schema, 'imports')}
          (id,source_id,idempotency_key,parser_version,state,received_count,conflict_count,pending_count,created_at)
          VALUES (${id},${sourceId},${idempotencyKey},${parserVersion},
            ${plan.records.length ? 'staging' : 'ready'},${plan.records.length},${plan.conflicts.length},${pending.size},now())`;
        const digest = createHash('sha256').update(original).digest();
        await tx`INSERT INTO ${tx.identifier(this.schema, 'import_artifacts')} (import_id,original_bytes,sha256,created_at)
          VALUES (${id},${original},${digest},now())`;
        for (const conflict of plan.conflicts) {
          const details = JSON.stringify({ ordinals: conflict.ordinals });
          await tx`INSERT INTO ${tx.identifier(this.schema, 'reconciliation_conflicts')} (id,import_id,conflict_type,state,details,created_at)
            VALUES (${randomUUID()},${id},${conflict.type},'open',${details}::text::jsonb,now())`;
        }
        return { id, created: true };
      });
    } catch (error) { cleanError(error); }
  }

  async stageBatch(importId: string, batchSize: number): Promise<{ staged: number; total: number; ready: boolean }> {
    assertUuid(importId);
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 4000) {
      throw new CatalogStagingError('El tamaño del lote debe estar entre 1 y 4000.');
    }
    try {
      return await this.sql.begin(async tx => {
        const imports = await tx<{ state: string; parser_version: string; received_count: number;
          original_bytes: Uint8Array | null }[]>`
          SELECT i.state,i.parser_version,i.received_count::integer,a.original_bytes FROM ${tx.identifier(this.schema, 'imports')} i
          LEFT JOIN ${tx.identifier(this.schema, 'import_artifacts')} a ON a.import_id=i.id WHERE i.id=${importId} FOR UPDATE OF i`;
        const entry = imports[0];
        if (imports.length !== 1 || !entry?.original_bytes) throw new CatalogStagingError('La importación o su respaldo no existen.');
        if (entry.parser_version !== parserVersion || !['staging', 'ready'].includes(entry.state)) {
          throw new CatalogStagingError('La importación no admite reanudación con esta versión o estado.');
        }
        const plan = prepareCatalog(entry.original_bytes);
        if (plan.records.length !== entry.received_count) throw new CatalogStagingError('El conteo no coincide con el respaldo.');
        const pending = pendingOrdinals(plan);
        const previous = await tx<{ ordinal: number; payload: unknown; outcome: string }[]>`
          SELECT ordinal::integer,payload,outcome FROM ${tx.identifier(this.schema, 'import_records')} WHERE import_id=${importId} ORDER BY ordinal`;
        for (let ordinal = 0; ordinal < previous.length; ordinal++) {
          const record = plan.records[ordinal];
          if (!record || previous[ordinal].ordinal !== ordinal ||
              !isDeepStrictEqual(previous[ordinal].payload, record.original) ||
              previous[ordinal].outcome !== (pending.has(ordinal) ? 'pending' : 'staged')) {
            throw new CatalogStagingError('El staging existente no coincide con el respaldo.');
          }
        }
        if (entry.state === 'ready' && previous.length !== plan.records.length) {
          throw new CatalogStagingError('El staging marcado como listo está incompleto.');
        }
        const end = Math.min(previous.length + batchSize, plan.records.length);
        for (let ordinal = previous.length; ordinal < end; ordinal++) {
          const payload = JSON.stringify(plan.records[ordinal].original);
          await tx`INSERT INTO ${tx.identifier(this.schema, 'import_records')} (id,import_id,ordinal,payload,outcome,created_at)
            VALUES (${randomUUID()},${importId},${ordinal},${payload}::text::jsonb,${pending.has(ordinal) ? 'pending' : 'staged'},now())`;
        }
        const ready = end === plan.records.length;
        if (ready && entry.state !== 'ready') await tx`UPDATE ${tx.identifier(this.schema, 'imports')} SET state='ready' WHERE id=${importId}`;
        return { staged: end, total: plan.records.length, ready };
      });
    } catch (error) { cleanError(error); }
  }
}
