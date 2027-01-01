import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { CatalogStagingError, CatalogStagingRepository } from '../src/backend/persistence/catalogStagingRepository';
import { PlaybackEvidenceError, PlaybackEvidenceRepository } from '../src/backend/persistence/playbackEvidenceRepository';
import type { ObservationInput } from '../src/backend/persistence/playbackEvidenceRepository';

let phase = 'identidad';

function fixture(id: string, url: string, name: string) {
  return {
    id, type: 'live_tv', name, originalName: name, country: 'CL', category: 'Noticias',
    language: null, logo: null, streamUrl: url, epgId: null,
    source: { id: 'synthetic-source', originalId: 'original' },
    provenance: [{ sourceId: 'other-synthetic-source', originalId: 'external' }],
    streamAlternatives: [{ url, sourceIds: ['synthetic-source'] },
      { url: `${url}?variant=2`, sourceIds: ['other-synthetic-source'] }],
    status: 'pending', enabled: false, lastChecked: null, lastSuccessfulCheck: null,
    lastPlayedAt: null, consecutiveFailures: 0, consecutiveUnreachableChecks: 0,
    playbackVerified: false, licenseVerified: false, redistributionAllowed: false,
    metadata: {}, history: [],
  };
}

async function main() {
  const url = new URL(process.env.DATABASE_URL_UNPOOLED || '');
  if (process.env.M3UA_DB_ENV !== 'local' || process.env.VERCEL_ENV || process.env.NODE_ENV === 'production' ||
      url.hostname !== '127.0.0.1' || url.port !== '5433' || url.username !== 'm3ua' ||
      url.pathname !== '/m3ua' || url.searchParams.get('sslmode') !== 'disable') {
    throw new Error('Destino local no autorizado.');
  }
  const admin = postgres(url.toString(), { max: 2, ssl: false, connect_timeout: 5, onnotice: () => {} });
  const schema = `m3ua_staging_test_${randomUUID().replaceAll('-', '')}`;
  let created = false;
  let worker: ReturnType<typeof postgres> | undefined;
  let catalogAdmin: ReturnType<typeof postgres> | undefined;
  try {
    const [target] = await admin`SELECT current_database() AS database,current_user AS username,
      current_setting('server_version') AS version,(SELECT system_identifier::text FROM pg_control_system()) AS system`;
    if (target.database !== 'm3ua' || target.username !== 'm3ua' || target.version !== '16.15' ||
        target.system !== process.env.M3UA_TEST_SYSTEM_ID) throw new Error('Identidad del servidor inesperada.');
    const migration1 = readFileSync('migrations/0001_relational_schema.sql', 'utf8');
    const migration3 = readFileSync('migrations/0003_import_artifacts.sql', 'utf8')
      .replaceAll('public.', `"${schema}".`);
    const migration4 = readFileSync('migrations/0004_evidence_locks.sql', 'utf8')
      .replaceAll('public.', `"${schema}".`);
    const source = randomUUID();
    const station = randomUUID();
    const otherStation = randomUUID();
    const stream = randomUUID();
    phase = 'preparación del esquema';
    await admin.begin(async tx => {
      await tx.unsafe(`CREATE SCHEMA "${schema}"`).simple();
      await tx.unsafe(`GRANT USAGE,CREATE ON SCHEMA "${schema}" TO m3ua_db_owner`).simple();
      await tx.unsafe(`GRANT USAGE ON SCHEMA "${schema}" TO m3ua_internal_jobs`).simple();
      await tx.unsafe(`GRANT USAGE ON SCHEMA "${schema}" TO m3ua_catalog_admin`).simple();
      await tx.unsafe(`SET LOCAL search_path TO "${schema}", public`).simple();
      await tx.unsafe(migration1).simple();
      await tx.unsafe(migration3).simple();
      await tx.unsafe(`ALTER TABLE "${schema}".stations OWNER TO m3ua_db_owner`).simple();
      await tx.unsafe(`ALTER TABLE "${schema}".playback_attempts OWNER TO m3ua_db_owner`).simple();
      await tx.unsafe(migration4).simple();
      await tx.unsafe(`GRANT SELECT ON "${schema}".sources,"${schema}".imports,"${schema}".import_records,
        "${schema}".reconciliation_conflicts,"${schema}".stations,"${schema}".station_streams,
        "${schema}".playback_attempts,"${schema}".playback_observations TO m3ua_internal_jobs`).simple();
      await tx.unsafe(`GRANT INSERT ON "${schema}".imports,"${schema}".import_records,
        "${schema}".reconciliation_conflicts,"${schema}".playback_attempts,
        "${schema}".playback_observations TO m3ua_internal_jobs`).simple();
      await tx.unsafe(`GRANT SELECT ON "${schema}".authorization_assessments TO m3ua_catalog_admin`).simple();
      await tx.unsafe(`GRANT INSERT ON "${schema}".authorization_assessments TO m3ua_catalog_admin`).simple();
      await tx.unsafe(`GRANT UPDATE (last_queried_at) ON "${schema}".sources TO m3ua_internal_jobs`).simple();
      await tx.unsafe(`GRANT UPDATE (state) ON "${schema}".imports TO m3ua_internal_jobs`).simple();
      await tx`INSERT INTO sources (id,legacy_key,content_scope,created_at,updated_at)
        VALUES (${source},'synthetic-source','tv',now(),now())`;
      await tx`INSERT INTO stations (id,kind,name,name_search,sort_key,sort_prefix,enabled,geography_key,geography_version,created_at,updated_at)
        VALUES (${station},'tv','test','test','\\x74','\\x74',false,'CL','1',now(),now()),
               (${otherStation},'radio','other','other','\\x6f','\\x6f',false,'CL','1',now(),now())`;
      await tx`INSERT INTO stream_urls (id,original_url,normalized_url,normalization_version,normalized_digest,protocol,created_at,updated_at)
        VALUES (${stream},'https://example.invalid/evidence','https://example.invalid/evidence','1',
          digest('https://example.invalid/evidence','sha256'),'https',now(),now())`;
      await tx`INSERT INTO station_streams VALUES
        (${station},${stream},0,true,false,now(),now()),
        (${otherStation},${stream},0,true,false,now(),now())`;
    });
    created = true;
    phase = 'permisos del proceso interno';
    worker = postgres(url.toString(), {
      max: 3, ssl: false, connect_timeout: 5, onnotice: () => {},
      connection: { role: 'm3ua_internal_jobs', search_path: `"${schema}",public` },
    });
    const [role] = await worker`SELECT current_user AS username`;
    assert.equal(role.username, 'm3ua_internal_jobs');
    const adminApplication = `m3ua_test_${randomUUID().replaceAll('-', '')}`;
    catalogAdmin = postgres(url.toString(), {
      max: 2, ssl: false, connect_timeout: 5, onnotice: () => {},
      connection: { role: 'm3ua_catalog_admin', search_path: `"${schema}",public`, application_name: adminApplication },
    });
    const repository = new CatalogStagingRepository(worker, schema);
    const records = [
      fixture('a', 'https://example.invalid/shared', 'Uno'),
      fixture('b', 'https://example.invalid/shared', 'Uno'),
      fixture('c', 'https://example.invalid/other', 'Otro'),
    ];
    const bytes = Buffer.from(JSON.stringify({ version: 1, type: 'live_tv', records }));
    const key = randomUUID();
    phase = 'inicio idempotente y concurrente';
    const [first, second] = await Promise.all([
      repository.begin(source, key, bytes), repository.begin(source, key, bytes),
    ]);
    assert.equal(first.id, second.id);
    assert.equal(Number(first.created) + Number(second.created), 1);
    await assert.rejects(repository.begin(source, key, Buffer.from(JSON.stringify({
      version: 1, type: 'live_tv', records: [records[0]],
    }))), CatalogStagingError);
    phase = 'reanudación concurrente';
    assert.deepEqual(await repository.stageBatch(first.id, 1), { staged: 1, total: 3, ready: false });
    const concurrent = await Promise.all([repository.stageBatch(first.id, 1), repository.stageBatch(first.id, 1)]);
    assert.deepEqual(concurrent.map(result => result.staged).sort(), [2, 3]);
    assert.deepEqual(await repository.stageBatch(first.id, 1), { staged: 3, total: 3, ready: true });
    const rows = await worker<{ ordinal: number; payload: unknown; outcome: string }[]>`
      SELECT ordinal::integer,payload,outcome FROM import_records WHERE import_id=${first.id} ORDER BY ordinal`;
    assert.deepEqual(rows.map(row => row.payload), records);
    assert.deepEqual(rows.map(row => row.outcome), ['pending', 'pending', 'pending']);
    const [artifact] = await worker<{ original_bytes: Uint8Array }[]>`
      SELECT original_bytes FROM import_artifacts WHERE import_id=${first.id}`;
    assert.deepEqual(Buffer.from(artifact.original_bytes), bytes);
    const [conflicts] = await worker<{ count: number }[]>`
      SELECT count(*)::integer AS count FROM reconciliation_conflicts WHERE import_id=${first.id}`;
    assert.ok(conflicts.count > 0);

    phase = 'rollback de staging';
    const rollbackImport = await repository.begin(source, randomUUID(), bytes);
    await admin.unsafe(`CREATE FUNCTION "${schema}".fail_test_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic rollback'; END $$`).simple();
    await admin.unsafe(`CREATE TRIGGER fail_test_insert BEFORE INSERT ON "${schema}".import_records
      FOR EACH ROW WHEN (NEW.import_id = '${rollbackImport.id}'::uuid AND NEW.ordinal = 1)
      EXECUTE FUNCTION "${schema}".fail_test_insert()`).simple();
    await assert.rejects(repository.stageBatch(rollbackImport.id, 3), CatalogStagingError);
    const [rolledBack] = await worker<{ count: number }[]>`
      SELECT count(*)::integer AS count FROM import_records WHERE import_id=${rollbackImport.id}`;
    assert.equal(rolledBack.count, 0);
    const [state] = await worker<{ state: string }[]>`SELECT state FROM imports WHERE id=${rollbackImport.id}`;
    assert.equal(state.state, 'staging');
    console.log('Repositorio: reintentos, concurrencia, reanudación, bytes, conflictos y rollback correctos.');

    phase = 'intentos de reproducción';
    const evidence = new PlaybackEvidenceRepository(worker, schema);
    const administrator = new PlaybackEvidenceRepository(catalogAdmin, schema);
    const requestKey = randomUUID();
    const relation = { stationId: station, streamUrlId: stream };
    const attempts = await Promise.all([evidence.beginAttempt(relation, requestKey), evidence.beginAttempt(relation, requestKey)]);
    assert.equal(attempts[0].id, attempts[1].id);
    assert.equal(attempts.filter(result => result.created).length, 1);
    await assert.rejects(evidence.beginAttempt({ stationId: otherStation, streamUrlId: stream }, requestKey), PlaybackEvidenceError);
    const observation = (id: string): ObservationInput => ({
      ...relation, id, attemptId: attempts[0].id, observedAt: null, observer: 'automated',
      start: 'not_tested', continuity: 'not_tested', image: 'not_tested', audible: 'not_tested',
      errorCode: null, evidenceRef: null,
    });
    const one = observation(randomUUID());
    const two = observation(randomUUID());
    phase = 'observaciones concurrentes';
    const revisions = await Promise.all([evidence.appendObservation(one), evidence.appendObservation(two)]);
    assert.deepEqual(revisions.map(result => result.revision).sort(), [1, 2]);
    assert.equal((await evidence.appendObservation(one)).created, false);
    await assert.rejects(evidence.appendObservation({ ...one, start: 'failed' }), PlaybackEvidenceError);
    await assert.rejects(evidence.appendObservation({ ...one, stationId: otherStation }), PlaybackEvidenceError);
    await assert.rejects(evidence.revoke(station, randomUUID(), 'test'), PlaybackEvidenceError);

    phase = 'esquema explícito sin estado de sesión';
    const defaultPathWorker = postgres(url.toString(), {
      max: 1, ssl: false, connect_timeout: 5, onnotice: () => {},
      connection: { role: 'm3ua_internal_jobs', search_path: 'pg_catalog,public' },
    });
    try {
      const stagingWithoutPath = new CatalogStagingRepository(defaultPathWorker, schema);
      const imported = await stagingWithoutPath.begin(source, randomUUID(), bytes);
      assert.equal((await stagingWithoutPath.stageBatch(imported.id, 3)).ready, true);
      const evidenceWithoutPath = new PlaybackEvidenceRepository(defaultPathWorker, schema);
      const attempt = await evidenceWithoutPath.beginAttempt(relation, randomUUID());
      assert.equal((await evidenceWithoutPath.appendObservation({
        ...observation(randomUUID()), attemptId: attempt.id,
      })).revision, 1);
    } finally {
      await defaultPathWorker.end();
    }

    phase = 'revocación concurrente';
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let signal!: (pid: number | null) => void;
    const ready = new Promise<number | null>(resolve => { signal = resolve; });
    const held = worker.begin(async tx => {
      const [{ pid }] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      const [stationLock] = await tx<{ locked: boolean }[]>`SELECT m3ua_lock_station(${station}) AS locked`;
      const [attemptLock] = await tx<{ locked: boolean }[]>`
        SELECT m3ua_lock_attempt(${attempts[0].id},${station},${stream}) AS locked`;
      assert.equal(stationLock.locked && attemptLock.locked, true);
      signal(pid);
      await gate;
    }).catch(error => { signal(null); throw error; });
    let revoked: Promise<{ id: string; created: boolean }> | undefined;
    const revocationId = randomUUID();
    try {
      const pid = await ready;
      assert.ok(pid);
      revoked = administrator.revoke(station, revocationId, 'test');
      let blocked = false;
      for (let i = 0; i < 100; i++) {
        const [row] = await admin<{ blocked: boolean }[]>`SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity WHERE application_name=${adminApplication}
            AND ${pid}::integer = ANY(pg_blocking_pids(pid))) AS blocked`;
        if (row.blocked) { blocked = true; break; }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.equal(blocked, true, 'La revocación debe esperar al bloqueo de estación.');
    } finally {
      release();
      const results = await Promise.allSettled([held, ...(revoked ? [revoked] : [])]);
      const failed = results.find(result => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    }
    assert.equal((await administrator.revoke(station, revocationId, 'test')).created, false);
    await assert.rejects(administrator.revoke(station, revocationId, 'other'), PlaybackEvidenceError);
    const [stationState] = await worker<{ status: string }[]>`SELECT status FROM stations WHERE id=${station}`;
    assert.equal(stationState.status, 'pending');
    console.log('Repositorio: estación→intento, observaciones, reintentos y revocación concurrente correctos.');
  } finally {
    if (catalogAdmin) await catalogAdmin.end();
    if (worker) await worker.end();
    if (created) {
      await admin.unsafe(`DROP SCHEMA "${schema}" CASCADE`).simple();
      const [{ remaining }] = await admin`SELECT count(*)::integer AS remaining FROM pg_namespace WHERE nspname=${schema}`;
      assert.equal(remaining, 0);
    }
    await admin.end();
  }
}

main().catch(error => {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
  const detail = error instanceof CatalogStagingError || error instanceof PlaybackEvidenceError ? ` ${error.message}` : '';
  console.error(`Falló la prueba en ${phase}${typeof code === 'string' && /^[A-Z0-9_]{1,30}$/.test(code) ? ` (${code})` : ''}.${detail}`);
  process.exitCode = 1;
});
