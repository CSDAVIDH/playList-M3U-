import 'server-only';

import { randomUUID } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import { sanitizedPostgresError } from './postgresRepositoryError';

type Stage = 'not_tested' | 'passed' | 'failed' | 'inconclusive';
type Observer = 'automated' | 'human' | 'historical';
type Relation = { stationId: string; streamUrlId: string };
export type ObservationInput = Relation & {
  id: string;
  attemptId: string;
  observedAt: string | null;
  observer: Observer;
  start: Stage;
  continuity: Stage;
  image: Stage;
  audible: Stage;
  errorCode: string | null;
  evidenceRef: string | null;
};

export class PlaybackEvidenceError extends Error {}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const stages: readonly string[] = ['not_tested', 'passed', 'failed', 'inconclusive'];
const observers: readonly string[] = ['automated', 'human', 'historical'];

function assertIds(...ids: string[]): void {
  if (ids.some(id => !uuid.test(id))) throw new PlaybackEvidenceError('Un identificador no es válido.');
}

function cleanError(error: unknown): never {
  const message = sanitizedPostgresError(error);
  if (message) throw new PlaybackEvidenceError(message);
  throw error;
}

async function lockStation(tx: TransactionSql, schema: string, stationId: string): Promise<void> {
  const [row] = await tx<{ locked: boolean }[]>`SELECT ${tx.identifier(schema, 'm3ua_lock_station')}(${stationId}) AS locked`;
  if (!row?.locked) throw new PlaybackEvidenceError('La estación no existe.');
}

export class PlaybackEvidenceRepository {
  constructor(private readonly sql: Sql, private readonly schema = 'public') {}

  async beginAttempt(relation: Relation, requestKey: string): Promise<{ id: string; created: boolean }> {
    assertIds(relation.stationId, relation.streamUrlId, requestKey);
    relation = { stationId: relation.stationId.toLowerCase(), streamUrlId: relation.streamUrlId.toLowerCase() };
    requestKey = requestKey.toLowerCase();
    try {
      return await this.sql.begin(async tx => {
        await lockStation(tx, this.schema, relation.stationId);
        const inserted = await tx<{ id: string }[]>`INSERT INTO ${tx.identifier(this.schema, 'playback_attempts')}
          (id,request_key,station_id,stream_url_id,created_at)
          VALUES (${randomUUID()},${requestKey},${relation.stationId},${relation.streamUrlId},now())
          ON CONFLICT (request_key) DO NOTHING RETURNING id`;
        if (inserted.length) return { id: inserted[0].id, created: true };
        const found = await tx<{ id: string; station_id: string; stream_url_id: string }[]>`
          SELECT id,station_id,stream_url_id FROM ${tx.identifier(this.schema, 'playback_attempts')} WHERE request_key=${requestKey}`;
        if (found.length !== 1 || found[0].station_id !== relation.stationId || found[0].stream_url_id !== relation.streamUrlId) {
          throw new PlaybackEvidenceError('La clave de intento corresponde a otra relación.');
        }
        return { id: found[0].id, created: false };
      });
    } catch (error) { cleanError(error); }
  }

  async appendObservation(input: ObservationInput): Promise<{ id: string; revision: number; created: boolean }> {
    assertIds(input.id, input.attemptId, input.stationId, input.streamUrlId);
    input = { ...input, id: input.id.toLowerCase(), attemptId: input.attemptId.toLowerCase(),
      stationId: input.stationId.toLowerCase(), streamUrlId: input.streamUrlId.toLowerCase() };
    if (!observers.includes(input.observer) || [input.start, input.continuity, input.image, input.audible].some(item => !stages.includes(item))) {
      throw new PlaybackEvidenceError('La observación contiene un resultado inválido.');
    }
    if ((input.errorCode !== null && typeof input.errorCode !== 'string') ||
        (input.evidenceRef !== null && typeof input.evidenceRef !== 'string')) {
      throw new PlaybackEvidenceError('Los detalles de observación no son válidos.');
    }
    if (input.observedAt !== null &&
        (!Number.isFinite(Date.parse(input.observedAt)) || new Date(input.observedAt).toISOString() !== input.observedAt)) {
      throw new PlaybackEvidenceError('La fecha de observación no es válida.');
    }
    try {
      return await this.sql.begin(async tx => {
        await lockStation(tx, this.schema, input.stationId);
        const [attempt] = await tx<{ locked: boolean }[]>`
          SELECT ${tx.identifier(this.schema, 'm3ua_lock_attempt')}(${input.attemptId},${input.stationId},${input.streamUrlId}) AS locked`;
        if (!attempt?.locked) throw new PlaybackEvidenceError('El intento no corresponde a la relación.');
        const rows = await tx<{ id: string; attempt_id: string; station_id: string; stream_url_id: string;
          revision: number; observed_at: Date | null; observer_kind: string; playback_start_result: string;
          playback_continuity_result: string; video_image_result: string; human_audible_result: string;
          error_code: string | null; evidence_ref: string | null }[]>`
          SELECT id,attempt_id,station_id,stream_url_id,revision,observed_at,observer_kind,
            playback_start_result,playback_continuity_result,video_image_result,human_audible_result,error_code,evidence_ref
          FROM ${tx.identifier(this.schema, 'playback_observations')} WHERE id=${input.id}`;
        if (rows.length) {
          const row = rows[0];
          if (row.attempt_id !== input.attemptId || row.station_id !== input.stationId ||
              row.stream_url_id !== input.streamUrlId || (row.observed_at?.toISOString() || null) !== input.observedAt ||
              row.observer_kind !== input.observer || row.playback_start_result !== input.start ||
              row.playback_continuity_result !== input.continuity || row.video_image_result !== input.image ||
              row.human_audible_result !== input.audible || row.error_code !== input.errorCode || row.evidence_ref !== input.evidenceRef) {
            throw new PlaybackEvidenceError('La clave de observación corresponde a otro contenido.');
          }
          return { id: row.id, revision: row.revision, created: false };
        }
        const [last] = await tx<{ revision: number }[]>`
          SELECT COALESCE(max(revision),0)::integer AS revision FROM ${tx.identifier(this.schema, 'playback_observations')} WHERE attempt_id=${input.attemptId}`;
        const revision = last.revision + 1;
        await tx`INSERT INTO ${tx.identifier(this.schema, 'playback_observations')}
          (id,attempt_id,station_id,stream_url_id,revision,observed_at,observer_kind,playback_start_result,
           playback_continuity_result,video_image_result,human_audible_result,error_code,evidence_ref,created_at)
          VALUES (${input.id},${input.attemptId},${input.stationId},${input.streamUrlId},${revision},
            ${input.observedAt},${input.observer},${input.start},${input.continuity},${input.image},
            ${input.audible},${input.errorCode},${input.evidenceRef},now())`;
        return { id: input.id, revision, created: true };
      });
    } catch (error) { cleanError(error); }
  }

  async revoke(stationId: string, id: string, scope: string, streamUrlId: string | null = null): Promise<{ id: string; created: boolean }> {
    assertIds(stationId, id, ...(streamUrlId === null ? [] : [streamUrlId]));
    stationId = stationId.toLowerCase();
    id = id.toLowerCase();
    streamUrlId = streamUrlId?.toLowerCase() || null;
    if (typeof scope !== 'string' || !scope.trim()) throw new PlaybackEvidenceError('El alcance de autorización no es válido.');
    try {
      return await this.sql.begin(async tx => {
        await lockStation(tx, this.schema, stationId);
        const rows = await tx<{ station_id: string; stream_url_id: string | null; decision: string; scope: string }[]>`
          SELECT station_id,stream_url_id,decision,scope FROM ${tx.identifier(this.schema, 'authorization_assessments')} WHERE id=${id}`;
        if (rows.length) {
          if (rows[0].station_id !== stationId || rows[0].stream_url_id !== streamUrlId ||
              rows[0].decision !== 'revoked' || rows[0].scope !== scope) {
            throw new PlaybackEvidenceError('La clave de autorización corresponde a otro contenido.');
          }
          return { id, created: false };
        }
        await tx`INSERT INTO ${tx.identifier(this.schema, 'authorization_assessments')}
          (id,station_id,stream_url_id,coverage,decision,scope,assessed_at,created_at)
          VALUES (${id},${stationId},${streamUrlId},${streamUrlId === null ? 'station' : 'stream'},'revoked',${scope},now(),now())`;
        return { id, created: true };
      });
    } catch (error) { cleanError(error); }
  }
}
