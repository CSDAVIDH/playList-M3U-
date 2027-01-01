import { strict as assert } from 'node:assert';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { test } from 'node:test';
import { SignJWT } from 'jose';
import { adminConfigured, adminCookieName, adminSessionMaxAge, createAdminSession, hasAdminSession, sameAdminOrigin } from '../src/backend/auth/adminAuth';
import { latestTvJob, readTvJob, retryTvJob, runTvBatch, startTvJob, validJobMessage, verifyQstash } from '../src/backend/services/tvJobs';
import { GET as getJobs, POST as createJob } from '../app/api/admin/tv-jobs/route';
import { POST as retryJob } from '../app/api/admin/tv-jobs/retry/route';
import { POST as inspectSources } from '../app/api/admin/sources/free-codecs/route';
import { DELETE as logout, GET as getSession, POST as login } from '../app/api/admin/session/route';
import { POST as worker } from '../app/api/worker/tv-check/route';

const names = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'QSTASH_TOKEN', 'QSTASH_CURRENT_SIGNING_KEY',
  'QSTASH_NEXT_SIGNING_KEY', 'APP_PUBLIC_URL', 'ADMIN_ACCESS_CODE_HASH', 'ADMIN_SESSION_SECRET', 'TV_CHECK_BATCH_SIZE'];
const id = '45a7e9bc-09d5-4290-8b05-f217b17e8c60';
const testCode = randomBytes(16).toString('hex');
const salt = randomBytes(16);
const testHash = `scrypt$32768$8$3$${salt.toString('hex')}$${scryptSync(testCode, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }).toString('hex')}`;

async function fixture(fn: () => Promise<void>) {
  const saved = new Map(names.map(name => [name, process.env[name]]));
  const originalFetch = globalThis.fetch;
  Object.assign(process.env, {
    UPSTASH_REDIS_REST_URL: 'https://redis.test', UPSTASH_REDIS_REST_TOKEN: 'test-redis-token',
    QSTASH_TOKEN: 'test-qstash-token', QSTASH_CURRENT_SIGNING_KEY: 'test-current-signing-key',
    QSTASH_NEXT_SIGNING_KEY: 'test-next-signing-key', APP_PUBLIC_URL: 'https://app.test',
    ADMIN_ACCESS_CODE_HASH: testHash, ADMIN_SESSION_SECRET: 'test-session-secret-with-at-least-32-characters',
  });
  try { await fn(); } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}

function response(result: unknown) {
  return new Response(JSON.stringify({ result }), { headers: { 'Content-Type': 'application/json' } });
}

function adminRedisMock() {
  const values = new Map<string, string>();
  let loginAttempts = 0;
  const fetcher: typeof fetch = async (_input, init) => {
    const command = JSON.parse(String(init?.body)) as (string | number)[];
    if (command[0] === 'EVAL' && command.includes('m3ua:admin:login-rate')) {
      loginAttempts++;
      return response(loginAttempts > 20 ? 0 : 1);
    }
    if (command[0] === 'SET') {
      values.set(String(command[1]), String(command[2]));
      return response('OK');
    }
    if (command[0] === 'GET') return response(values.get(String(command[1])) || null);
    if (command[0] === 'DEL') return response(values.delete(String(command[1])) ? 1 : 0);
    throw new Error(`Comando Redis inesperado: ${String(command[0])}`);
  };
  return { fetcher, values };
}

test('firma de QStash valida claves actual y siguiente, URL y cuerpo', async () => fixture(async () => {
  const body = JSON.stringify({ id, offset: 0, generation: 0 });
  const path = '/api/worker/tv-check';
  const sign = async (key: string) => new SignJWT({ body: createHash('sha256').update(body).digest('base64url') })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('Upstash').setSubject(`https://app.test${path}`)
    .setExpirationTime('5m').sign(new TextEncoder().encode(key));
  for (const key of ['test-current-signing-key', 'test-next-signing-key']) {
    const request = new Request(`https://app.test${path}`, { headers: { 'upstash-signature': await sign(key) } });
    await verifyQstash(request, body, path);
    await assert.rejects(verifyQstash(request, `${body} `, path));
    await assert.rejects(verifyQstash(request, body, '/api/worker/tv-check/failure'));
  }
  await assert.rejects(verifyQstash(new Request('https://app.test', { headers: { 'upstash-signature': 'invalid' } }), body, path));
}));

test('sesión administrativa valida el código y consulta su registro activo', async () => fixture(async () => {
  const redis = adminRedisMock();
  globalThis.fetch = redis.fetcher;
  assert.equal(adminConfigured(), true);
  assert.equal(await createAdminSession('incorrecto'), null);
  assert.equal(await createAdminSession('corto'), null);
  const token = await createAdminSession(testCode);
  assert.ok(token);
  assert.equal(await hasAdminSession(new Request('https://app.test', { headers: { cookie: `m3ua_admin=${token}` } })), true);
  assert.equal(await hasAdminSession(new Request('https://app.test', { headers: { cookie: `m3ua_admin=${token}x` } })), false);
  assert.equal(sameAdminOrigin(new Request('https://app.test', { headers: { origin: 'https://app.test' } })), true);
  assert.equal(sameAdminOrigin(new Request('https://app.test', { headers: { origin: 'https://other.test' } })), false);
  assert.equal(redis.values.size, 1);
}));

test('el login usa errores genéricos, crea cookie segura en producción y limita intentos', async () => fixture(async () => {
  const redis = adminRedisMock();
  globalThis.fetch = redis.fetcher;
  const submit = (code: string) => login(new Request('https://app.test/api/admin/session', {
    method: 'POST', headers: { origin: 'https://app.test', 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  }));
  const wrongCode = await submit('incorrecto');
  const shortCode = await submit('corto');
  assert.equal(wrongCode.status, 401);
  assert.equal(shortCode.status, 401);
  assert.deepEqual(await wrongCode.json(), await shortCode.json());
  const legacy = await login(new Request('https://app.test/api/admin/session', {
    method: 'POST', headers: { origin: 'https://app.test', 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password: 'legacy' }),
  }));
  assert.equal(legacy.status, 400);

  const previousNodeEnv = process.env.NODE_ENV;
  Object.assign(process.env, { NODE_ENV: 'production' });
  try {
    const valid = await submit(testCode);
    assert.equal(valid.status, 200);
    const cookie = valid.headers.get('set-cookie') || '';
    assert.match(cookie, new RegExp(`^${adminCookieName}=`));
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /Secure/i);
    assert.match(cookie, /SameSite=strict/i);
    assert.match(cookie, /Path=\/api/i);
    assert.match(cookie, new RegExp(`Max-Age=${adminSessionMaxAge}`));
  } finally {
    if (previousNodeEnv === undefined) Reflect.deleteProperty(process.env, 'NODE_ENV');
    else Object.assign(process.env, { NODE_ENV: previousNodeEnv });
  }

  for (let attempt = 0; attempt < 17; attempt++) {
    assert.equal((await submit('incorrecto')).status, 401);
  }
  const blocked = await submit(testCode);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '60');
}));

test('el cierre revoca la cookie y el token anterior no puede reutilizarse', async () => fixture(async () => {
  const redis = adminRedisMock();
  globalThis.fetch = redis.fetcher;
  const token = await createAdminSession(testCode);
  assert.ok(token);
  const headers = { origin: 'https://app.test', cookie: `${adminCookieName}=${token}` };
  assert.equal((await getSession(new Request('https://app.test/api/admin/session', { headers }))).status, 200);
  const ended = await logout(new Request('https://app.test/api/admin/session', { method: 'DELETE', headers }));
  assert.equal(ended.status, 200);
  assert.match(ended.headers.get('set-cookie') || '', /Max-Age=0/i);
  const session = await getSession(new Request('https://app.test/api/admin/session', { headers: { cookie: `${adminCookieName}=${token}` } }));
  assert.deepEqual(await session.json(), { configured: true, authenticated: false });
  assert.equal((await getJobs(new Request('https://app.test/api/admin/tv-jobs', { headers: { cookie: `${adminCookieName}=${token}` } }))).status, 401);
}));

test('rechaza tokens expirados y las rutas fallan cerradas si Redis no puede validar sesiones', async () => fixture(async () => {
  const redis = adminRedisMock();
  globalThis.fetch = redis.fetcher;
  const activeToken = await createAdminSession(testCode);
  assert.ok(activeToken);
  const expired = await new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('m3ua').setAudience('m3ua-admin').setJti(id)
    .setIssuedAt().setExpirationTime(Math.floor(Date.now() / 1000) - 1)
    .sign(new TextEncoder().encode(process.env.ADMIN_SESSION_SECRET));
  redis.values.set(`m3ua:admin:session:${id}`, '1');
  assert.equal(await hasAdminSession(new Request('https://app.test', { headers: { cookie: `${adminCookieName}=${expired}` } })), false);
  globalThis.fetch = async () => { throw new Error('Redis offline'); };
  assert.equal((await getSession(new Request('https://app.test/api/admin/session', {
    headers: { cookie: `${adminCookieName}=${activeToken}` },
  }))).status, 503);
  assert.equal((await getJobs(new Request('https://app.test/api/admin/tv-jobs', {
    headers: { cookie: `${adminCookieName}=${activeToken}` },
  }))).status, 503);
  assert.equal((await login(new Request('https://app.test/api/admin/session', {
    method: 'POST', headers: { origin: 'https://app.test' }, body: JSON.stringify({ code: testCode }),
  }))).status, 503);
}));

test('la administración no se configura sin hash válido o sin infraestructura requerida', async () => fixture(async () => {
  for (const hash of ['', 'invalid', testHash.replace('32768', '1024')]) {
    process.env.ADMIN_ACCESS_CODE_HASH = hash;
    assert.equal(adminConfigured(), false);
    assert.equal((await login(new Request('https://app.test/api/admin/session', {
      method: 'POST', headers: { origin: 'https://app.test' }, body: JSON.stringify({ code: testCode }),
    }))).status, 503);
  }
  process.env.ADMIN_ACCESS_CODE_HASH = testHash;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  assert.equal(adminConfigured(), false);
}));

test('la cola y el análisis de fuentes requieren sesión administrativa', async () => fixture(async () => {
  const unauthenticatedGet = await getJobs(new Request('https://app.test/api/admin/tv-jobs'));
  assert.equal(unauthenticatedGet.status, 401);
  assert.equal((await retryJob(new Request('https://app.test/api/admin/tv-jobs/retry', {
    method: 'POST', headers: { origin: 'https://app.test' },
  }))).status, 401);
  assert.equal((await inspectSources(new Request('https://app.test/api/admin/sources/free-codecs', {
    method: 'POST', headers: { origin: 'https://app.test' },
  }))).status, 401);
  assert.equal((await createJob(new Request('https://app.test/api/admin/tv-jobs', {
    method: 'POST', headers: { origin: 'https://other.test' },
  }))).status, 403);
  assert.equal((await createJob(new Request('https://app.test/api/admin/tv-jobs', {
    method: 'POST', headers: { origin: 'https://app.test' },
  }))).status, 401);
}));

test('el propietario puede consultar e iniciar la cola, el worker sigue exigiendo firma', async () => fixture(async () => {
  const sessionRedis = adminRedisMock();
  globalThis.fetch = sessionRedis.fetcher;
  const token = await createAdminSession(testCode);
  assert.ok(token);
  const headers = { cookie: `m3ua_admin=${token}`, origin: 'https://app.test' };
  globalThis.fetch = async (input, init) => {
    const command = JSON.parse(String(init?.body)) as (string | number)[];
    if (String(command[1] || '').startsWith('m3ua:admin:session:')) return sessionRedis.fetcher(input, init);
    return response(null);
  };
  const result = await getJobs(new Request('https://app.test/api/admin/tv-jobs', { headers }));
  assert.equal(result.status, 200);
  assert.equal((await result.json()).mode, 'persistent');
  assert.equal((await createJob(new Request('https://app.test/api/admin/tv-jobs', { method: 'POST', headers }))).status, 400);
  assert.equal((await worker(new Request('https://app.test/api/worker/tv-check', { method: 'POST', body: JSON.stringify({ id, offset: 0, generation: 0 }) }))).status, 401);
}));

test('sin infraestructura la sesión administrativa conserva el modo local', async () => fixture(async () => {
  delete process.env.QSTASH_TOKEN;
  const sessionRedis = adminRedisMock();
  globalThis.fetch = sessionRedis.fetcher;
  const token = await createAdminSession(testCode);
  assert.ok(token);
  globalThis.fetch = async (input, init) => {
    const command = JSON.parse(String(init?.body)) as (string | number)[];
    if (String(command[1] || '').startsWith('m3ua:admin:session:')) return sessionRedis.fetcher(input, init);
    return response(null);
  };
  const result = await getJobs(new Request('https://app.test/api/admin/tv-jobs', { headers: { cookie: `m3ua_admin=${token}` } }));
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { mode: 'local', job: null, results: [] });
}));

test('crea el trabajo en Redis antes de publicarlo y rechaza duplicados', async () => fixture(async () => {
  const calls: string[] = [];
  let duplicate = false;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://redis.test')) {
      calls.push('redis');
      const command = JSON.parse(String(init?.body)) as string[];
      if (command[0] === 'DEL') return response(1);
      assert.equal(command[0], 'EVAL');
      return response(duplicate && command[1].includes("EXISTS', KEYS[1]") ? 0 : 1);
    }
    calls.push('qstash');
    return new Response(JSON.stringify({ messageId: 'message-test' }), { headers: { 'Content-Type': 'application/json' } });
  };
  await startTvJob([{ id: 'a'.repeat(64), url: 'https://example.test/a.m3u8' }]);
  assert.deepEqual(calls, ['redis', 'redis', 'qstash']);
  duplicate = true;
  await assert.rejects(startTvJob([{ id: 'b'.repeat(64), url: 'https://example.test/b.m3u8' }]), /curso/);
  assert.deepEqual(calls, ['redis', 'redis', 'qstash', 'redis', 'redis', 'redis']);
}));

test('recupera metadatos y resultados persistidos paginados', async () => fixture(async () => {
  globalThis.fetch = async (_input, init) => {
    const command = JSON.parse(String(init?.body)) as string[];
    if (command[0] === 'GET') return response(id);
    if (command[0] === 'HGETALL') return response(['id', id, 'status', 'completed', 'total', '1', 'processed', '1',
      'active', '0', 'inactive', '0', 'unknown', '1', 'errors', '0', 'generation', '0',
      'createdAt', '2026-01-01', 'updatedAt', '2026-01-02', 'finishedAt', '2026-01-02']);
    if (command[0] === 'LRANGE') return response([JSON.stringify({ id: 'a'.repeat(64), result: { status: 'unknown', detail: 'Sin confirmar', checkedAt: '2026-01-02' } })]);
    throw new Error('Comando inesperado');
  };
  const restored = await latestTvJob(0);
  assert.equal(restored.job?.status, 'completed');
  assert.equal(restored.job?.processed, 1);
  assert.equal(restored.results[0].result.status, 'unknown');
  assert.equal((await readTvJob(id))?.unknown, 1);
}));

test('fallo del worker conserva el cursor y libera el bloqueo', async () => fixture(async () => {
  const commands: string[] = [];
  globalThis.fetch = async (_input, init) => {
    const command = JSON.parse(String(init?.body)) as string[];
    commands.push(command[0]);
    if (command[0] === 'SET') return response('OK');
    if (command[0] === 'HGETALL') return response(['id', id, 'status', 'processing', 'processed', '0', 'total', '1', 'generation', '0']);
    if (command[0] === 'HGET') return response(null);
    if (command[0] === 'EVAL') return response(1);
    throw new Error('Comando inesperado');
  };
  await assert.rejects(runTvBatch(id, 0, 0), /lote/);
  assert.deepEqual(commands, ['SET', 'HGETALL', 'HGET', 'EVAL']);
}));

test('procesa un lote, confirma sus resultados y programa el siguiente', async () => fixture(async () => {
  process.env.TV_CHECK_BATCH_SIZE = '1';
  let published = 0;
  let committed = 0;
  globalThis.fetch = async (input, init) => {
    if (!String(input).startsWith('https://redis.test')) {
      published++;
      const body = JSON.parse(String(init?.body)) as { id: string; offset: number; generation: number };
      assert.deepEqual(body, { id, offset: 1, generation: 0 });
      return new Response(JSON.stringify({ messageId: 'message-test' }), { headers: { 'Content-Type': 'application/json' } });
    }
    const command = JSON.parse(String(init?.body)) as string[];
    if (command[0] === 'SET') return response('OK');
    if (command[0] === 'HGETALL') return response(['id', id, 'status', 'processing', 'processed', '0', 'total', '2', 'generation', '0']);
    if (command[0] === 'HGET') return response(JSON.stringify([{ id: 'a'.repeat(64), url: 'http://127.0.0.1/stream.m3u8' }]));
    if (command[0] === 'ZREM') return response(1);
    if (command[0] === 'EVAL') {
      if (command[1].includes("local results = cjson.decode")) {
        const results = JSON.parse(command[11]) as { result: { status: string } }[];
        assert.equal(results[0].result.status, 'unknown');
        committed++;
      }
      return response(1);
    }
    throw new Error('Comando inesperado');
  };
  await runTvBatch(id, 0, 0, async () => ({ status: 'unknown', detail: 'Sin confirmar', checkedAt: '2026-01-01' }));
  assert.equal(committed, 1);
  assert.equal(published, 1);
}));

test('bloquea un worker concurrente sobre el mismo trabajo', async () => fixture(async () => {
  globalThis.fetch = async () => response(null);
  await assert.rejects(runTvBatch(id, 0, 0), /ocupado/);
}));

test('último lote finaliza sin publicar otro mensaje', async () => fixture(async () => {
  let published = false;
  globalThis.fetch = async (input, init) => {
    if (!String(input).startsWith('https://redis.test')) { published = true; throw new Error('Publicación inesperada'); }
    const command = JSON.parse(String(init?.body)) as string[];
    if (command[0] === 'SET') return response('OK');
    if (command[0] === 'HGETALL') return response(['id', id, 'status', 'processing', 'processed', '0', 'total', '1', 'generation', '0']);
    if (command[0] === 'HGET') return response(JSON.stringify([{ id: 'a'.repeat(64), url: 'http://127.0.0.1/stream.m3u8' }]));
    if (command[0] === 'ZREM' || command[0] === 'EVAL') return response(1);
    throw new Error('Comando inesperado');
  };
  await runTvBatch(id, 0, 0, async () => ({ status: 'unknown', detail: 'Sin confirmar', checkedAt: '2026-01-01' }));
  assert.equal(published, false);
}));

test('reintento requiere un trabajo fallido y valida mensajes', async () => fixture(async () => {
  globalThis.fetch = async () => response(['id', id, 'status', 'completed', 'processed', '1', 'total', '1', 'generation', '0']);
  await assert.rejects(retryTvJob(id), /reintentar/);
  assert.equal(validJobMessage({ id, offset: 0, generation: 0 }), true);
  assert.equal(validJobMessage({ id, offset: -1, generation: 0 }), false);
  assert.equal(validJobMessage({ id: 'invalid', offset: 0, generation: 0 }), false);
}));

test('reintenta desde el cursor guardado con una nueva generación', async () => fixture(async () => {
  let published = false;
  globalThis.fetch = async (input, init) => {
    if (!String(input).startsWith('https://redis.test')) {
      assert.deepEqual(JSON.parse(String(init?.body)), { id, offset: 1, generation: 3 });
      published = true;
      return new Response(JSON.stringify({ messageId: 'message-test' }), { headers: { 'Content-Type': 'application/json' } });
    }
    const command = JSON.parse(String(init?.body)) as string[];
    if (command[0] === 'HGETALL') return response(['id', id, 'status', 'failed', 'processed', '1', 'total', '2', 'generation', '2']);
    if (command[0] === 'EVAL') return response(1);
    throw new Error('Comando inesperado');
  };
  await retryTvJob(id);
  assert.equal(published, true);
}));

test('una entrega repetida programa el cursor actual sin volver a comprobar el lote', async () => fixture(async () => {
  let published = false;
  globalThis.fetch = async (input, init) => {
    if (!String(input).startsWith('https://redis.test')) {
      assert.deepEqual(JSON.parse(String(init?.body)), { id, offset: 2, generation: 0 });
      published = true;
      return new Response(JSON.stringify({ messageId: 'message-test' }), { headers: { 'Content-Type': 'application/json' } });
    }
    const command = JSON.parse(String(init?.body)) as string[];
    if (command[0] === 'SET') return response('OK');
    if (command[0] === 'HGETALL') return response(['id', id, 'status', 'processing', 'processed', '2', 'total', '4', 'generation', '0']);
    if (command[0] === 'EVAL') return response(1);
    throw new Error('No debe volver a leer el lote anterior');
  };
  await runTvBatch(id, 0, 0);
  assert.equal(published, true);
}));
