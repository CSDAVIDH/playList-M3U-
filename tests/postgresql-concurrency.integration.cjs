const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitForBlock(sql, blocker, blocked) {
  for (let i = 0; i < 100; i++) {
    const [row] = await sql`SELECT ${blocker}::integer = ANY(pg_blocking_pids(${blocked}::integer)) AS blocked`;
    if (row.blocked) return;
    await delay(50);
  }
  throw new Error('No se observó el bloqueo concurrente esperado.');
}

async function testConcurrentRollback(sql) {
  const rollback = new Error('rollback sintético');
  const url = `https://example.invalid/${randomUUID()}`;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let firstReady;
  const firstStarted = new Promise(resolve => { firstReady = resolve; });
  let secondReady;
  const secondStarted = new Promise(resolve => { secondReady = resolve; });

  const first = sql.begin(async tx => {
    const [{ pid }] = await tx`SELECT pg_backend_pid() AS pid`;
    await tx`INSERT INTO stream_urls (id,original_url,normalized_url,normalization_version,normalized_digest,protocol,created_at,updated_at)
      VALUES (${randomUUID()},${url},${url},'concurrency-test',digest(${url},'sha256'),'https',now(),now())`;
    firstReady(pid);
    await gate;
    throw rollback;
  }).catch(error => { if (error !== rollback) { firstReady(null); throw error; } });

  let second;
  try {
    const firstPid = await firstStarted;
    assert.ok(firstPid, 'No se inició la primera transacción.');
    second = sql.begin(async tx => {
      const [{ pid }] = await tx`SELECT pg_backend_pid() AS pid`;
      secondReady(pid);
      await tx`INSERT INTO stream_urls (id,original_url,normalized_url,normalization_version,normalized_digest,protocol,created_at,updated_at)
        VALUES (${randomUUID()},${url},${url},'concurrency-test',digest(${url},'sha256'),'https',now(),now())`;
      throw rollback;
    }).catch(error => { if (error !== rollback) { secondReady(null); throw error; } });
    const secondPid = await secondStarted;
    assert.ok(secondPid, 'No se inició la segunda transacción.');
    await waitForBlock(sql, firstPid, secondPid);
  } finally {
    release();
    const outcomes = await Promise.allSettled([first, ...(second ? [second] : [])]);
    const failed = outcomes.find(outcome => outcome.status === 'rejected');
    if (failed) throw failed.reason;
  }
  const [{ count }] = await sql`SELECT count(*)::integer AS count FROM stream_urls WHERE normalized_url=${url}`;
  assert.equal(count, 0, 'Las transacciones sintéticas deben revertirse.');
}

async function testStationAttemptLocks(sql, migration) {
  const schema = `m3ua_test_${randomUUID().replaceAll('-', '')}`;
  const station = randomUUID();
  const stream = randomUUID();
  const attempt = randomUUID();
  const authorization = randomUUID();
  let created = false;
  const setPath = tx => tx.unsafe(`SET LOCAL search_path TO "${schema}", public`).simple();
  try {
    await sql.begin(async tx => {
      await tx.unsafe(`CREATE SCHEMA "${schema}"`).simple();
      await setPath(tx);
      await tx.unsafe(migration).simple();
      await tx`INSERT INTO stations (id,kind,name,name_search,sort_key,sort_prefix,enabled,geography_key,geography_version,created_at,updated_at)
        VALUES (${station},'tv','test','test','\\x74','\\x74',false,'test','1',now(),now())`;
      await tx`INSERT INTO stream_urls (id,original_url,normalized_url,normalization_version,normalized_digest,protocol,created_at,updated_at)
        VALUES (${stream},'https://example.invalid/test','https://example.invalid/test','1',digest('https://example.invalid/test','sha256'),'https',now(),now())`;
      await tx`INSERT INTO station_streams VALUES (${station},${stream},0,true,false,now(),now())`;
      await tx`INSERT INTO playback_attempts VALUES (${attempt},${randomUUID()},${station},${stream},now())`;
      await tx`INSERT INTO authorization_assessments (id,station_id,coverage,decision,scope,evidence_ref,valid_from,valid_until,created_at)
        VALUES (${authorization},${station},'station','granted','test','test',now(),now()+interval '1 hour',now())`;
    });
    created = true;

    async function orderedPair(firstWork, secondWork) {
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      let firstReady;
      const firstStarted = new Promise(resolve => { firstReady = resolve; });
      let secondReady;
      const secondStarted = new Promise(resolve => { secondReady = resolve; });
      let acquiredStation = false;
      const first = sql.begin(async tx => {
        await setPath(tx);
        await tx`SET LOCAL lock_timeout = '10s'`;
        const [{ pid }] = await tx`SELECT pg_backend_pid() AS pid`;
        await tx`SELECT id FROM stations WHERE id=${station} FOR UPDATE`;
        await tx`SELECT id FROM playback_attempts WHERE id=${attempt} FOR UPDATE`;
        await firstWork(tx);
        firstReady(pid);
        await gate;
      }).catch(error => { firstReady(null); throw error; });
      let second;
      try {
        const firstPid = await firstStarted;
        assert.ok(firstPid, 'No se inició la primera transacción ordenada.');
        second = sql.begin(async tx => {
          await setPath(tx);
          await tx`SET LOCAL lock_timeout = '10s'`;
          const [{ pid }] = await tx`SELECT pg_backend_pid() AS pid`;
          secondReady(pid);
          await tx`SELECT id FROM stations WHERE id=${station} FOR UPDATE`;
          acquiredStation = true;
          await tx`SELECT id FROM playback_attempts WHERE id=${attempt} FOR UPDATE`;
          await secondWork(tx);
        }).catch(error => { secondReady(null); throw error; });
        const secondPid = await secondStarted;
        assert.ok(secondPid, 'No se inició la segunda transacción ordenada.');
        await waitForBlock(sql, firstPid, secondPid);
        assert.equal(acquiredStation, false, 'La segunda transacción debe esperar por la estación.');
      } finally {
        release();
        const outcomes = await Promise.allSettled([first, ...(second ? [second] : [])]);
        const failed = outcomes.find(outcome => outcome.status === 'rejected');
        if (failed) throw failed.reason;
      }
      assert.equal(acquiredStation, true);
    }

    const observation1 = randomUUID();
    const observation2 = randomUUID();
    const insertObservation = (tx, id, revision) => tx`INSERT INTO playback_observations
      (id,attempt_id,station_id,stream_url_id,revision,observer_kind,playback_start_result,playback_continuity_result,video_image_result,human_audible_result,created_at)
      VALUES (${id},${attempt},${station},${stream},${revision},'automated','not_tested','not_tested','not_tested','not_tested',now())`;
    await orderedPair(
      async tx => { await insertObservation(tx, observation1, 1); },
      async tx => {
        const [{ revision }] = await tx`SELECT max(revision)::integer AS revision FROM playback_observations WHERE attempt_id=${attempt}`;
        assert.equal(revision, 1);
        await insertObservation(tx, observation2, revision + 1);
      },
    );

    await orderedPair(
      async tx => {
        const [{ decision }] = await tx`SELECT decision FROM authorization_assessments WHERE id=${authorization}`;
        assert.equal(decision, 'granted');
        await tx`INSERT INTO station_status_events
          (id,station_id,stream_url_id,to_status,reason_code,policy_version,playback_observation_id,authorization_assessment_id,authorization_coverage,occurred_at,actor)
          VALUES (${randomUUID()},${station},${stream},'pending','test','test',${observation2},${authorization},'station',now(),'test')`;
      },
      async tx => {
        await tx`INSERT INTO authorization_assessments (id,station_id,coverage,decision,scope,created_at)
          VALUES (${randomUUID()},${station},'station','revoked','test',now())`;
      },
    );
    await sql.begin(async tx => {
      await setPath(tx);
      const [{ revisions }] = await tx`SELECT count(*)::integer AS revisions FROM playback_observations WHERE attempt_id=${attempt}`;
      const [{ revocations }] = await tx`SELECT count(*)::integer AS revocations FROM authorization_assessments WHERE station_id=${station} AND decision='revoked'`;
      assert.equal(revisions, 2);
      assert.equal(revocations, 1);
    });
  } finally {
    if (created) {
      await sql.unsafe(`DROP SCHEMA "${schema}" CASCADE`).simple();
      const [{ remaining }] = await sql`SELECT count(*)::integer AS remaining FROM pg_namespace WHERE nspname=${schema}`;
      assert.equal(remaining, 0, 'No se eliminó el esquema sintético.');
    }
  }
}

module.exports = { testConcurrentRollback, testStationAttemptLocks };
