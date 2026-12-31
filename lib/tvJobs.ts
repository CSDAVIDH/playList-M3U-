import { randomUUID } from 'node:crypto';
import { Client, Receiver } from '@upstash/qstash';
import { checkStream } from './checkStream';
import type { Availability } from './availability';
import { acquireCheck, acquireItemCheck, redisCommand, releaseCheck, releaseItemCheck } from './redis';

type JobItem = { id: string; url: string };
export type JobStatus = 'pending' | 'processing' | 'completed' | 'failed';
export type TvJob = {
  id: string; status: JobStatus; total: number; processed: number;
  active: number; inactive: number; unknown: number; errors: number;
  generation: number;
  createdAt: string; updatedAt: string; finishedAt: string;
};
export type JobResult = { id: string; result: Availability };
const prefix = 'm3ua:tv-job:';
const activeKey = `${prefix}active`;
const latestKey = `${prefix}latest`;
const ttl = 7 * 86400;
const chunkSize = 10;
const jobIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Falta configurar ${name}.`);
  return value;
}

export function publicOrigin(): string {
  const vercel = process.env.VERCEL_URL;
  const origin = process.env.APP_PUBLIC_URL || (vercel && /^[a-z0-9.-]+$/i.test(vercel) ? `https://${vercel}` : '');
  if (!origin) throw new Error('Falta configurar APP_PUBLIC_URL.');
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('APP_PUBLIC_URL debe ser un origen HTTPS público.');
  }
  return url.origin;
}

export function persistentJobsConfigured(): boolean {
  if (!['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'QSTASH_TOKEN', 'QSTASH_CURRENT_SIGNING_KEY', 'QSTASH_NEXT_SIGNING_KEY'].every(name => !!process.env[name])) return false;
  try { publicOrigin(); return true; } catch { return false; }
}

export function jobConfig(): void {
  for (const name of ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'QSTASH_TOKEN', 'QSTASH_CURRENT_SIGNING_KEY', 'QSTASH_NEXT_SIGNING_KEY']) setting(name);
  publicOrigin();
}

function keys(id: string) {
  if (!jobIdPattern.test(id)) throw new Error('Identificador de trabajo inválido.');
  return { meta: `${prefix}${id}:meta`, items: `${prefix}${id}:items`, results: `${prefix}${id}:results`, lock: `${prefix}${id}:lock` };
}

export async function publishBatch(id: string, offset: number, generation: number): Promise<void> {
  const origin = publicOrigin();
  await new Client({ token: setting('QSTASH_TOKEN') }).publishJSON({
    url: `${origin}/api/worker/tv-check`,
    body: { id, offset, generation },
    deduplicationId: `tv-${id}-${offset}-${generation}`,
    failureCallback: `${origin}/api/worker/tv-check/failure`,
    retries: 3,
    retryDelay: '20000',
    timeout: 25,
    delay: 2,
  });
}

export async function verifyQstash(request: Request, body: string, path: string): Promise<void> {
  const signature = request.headers.get('upstash-signature') || '';
  await new Receiver({
    currentSigningKey: setting('QSTASH_CURRENT_SIGNING_KEY'),
    nextSigningKey: setting('QSTASH_NEXT_SIGNING_KEY'),
    devMode: false,
  }).verify({ signature, body, url: `${publicOrigin()}${path}` });
}

const createScript = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
if redis.call('EXISTS', KEYS[4]) == 0 then return -1 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[3])
redis.call('SET', KEYS[2], ARGV[1], 'EX', ARGV[3])
redis.call('HSET', KEYS[3], 'id', ARGV[1], 'status', 'pending', 'total', ARGV[4],
  'processed', '0', 'active', '0', 'inactive', '0', 'unknown', '0', 'errors', '0', 'generation', '0',
  'createdAt', ARGV[2], 'updatedAt', ARGV[2], 'finishedAt', '')
redis.call('EXPIRE', KEYS[3], ARGV[3])
redis.call('EXPIRE', KEYS[4], ARGV[3])
return 1
`;

export async function startTvJob(items: JobItem[]): Promise<string> {
  jobConfig();
  if (!items.length || new Set(items.map(item => item.id)).size !== items.length) throw new Error('La selección de canales está vacía o contiene duplicados.');
  if (items.some(item => Buffer.byteLength(item.url, 'utf8') > 8192)) throw new Error('La lista contiene una URL demasiado larga.');
  const id = randomUUID();
  const key = keys(id);
  const groups: (string | number)[][] = [];
  let group: (string | number)[] = [];
  let size = 0;
  for (let i = 0; i < items.length; i += chunkSize) {
    const chunk = JSON.stringify(items.slice(i, i + chunkSize));
    const length = Buffer.byteLength(chunk);
    if (group.length && size + length > 256 * 1024) { groups.push(group); group = []; size = 0; }
    group.push(Math.floor(i / chunkSize), chunk);
    size += length;
  }
  if (group.length) groups.push(group);
  try {
    for (let i = 0; i < groups.length; i += 4) {
      await Promise.all(groups.slice(i, i + 4).map(entries => redisCommand('EVAL', `
redis.call('HSET', KEYS[1], unpack(ARGV, 2))
redis.call('EXPIRE', KEYS[1], ARGV[1])
return 1
`, 1, key.items, 600, ...entries)));
    }
    const created = await redisCommand<number>('EVAL', createScript, 4, activeKey, latestKey, key.meta, key.items,
      id, new Date().toISOString(), ttl, items.length);
    if (created === 0) throw new Error('Ya hay una comprobación en curso.');
    if (created !== 1) throw new Error('No se pudo preparar el trabajo.');
  } catch (error) {
    try { await redisCommand('DEL', key.items); }
    catch { console.error('No se pudo limpiar la preparación del trabajo; caducará automáticamente.'); }
    throw error;
  }
  try {
    await publishBatch(id, 0, 0);
  } catch (error) {
    await failTvJob(id, 0, 0);
    throw error;
  }
  return id;
}

function hashToObject(raw: unknown): Record<string, string> {
  if (Array.isArray(raw)) {
    const result: Record<string, string> = {};
    for (let i = 0; i + 1 < raw.length; i += 2) result[String(raw[i])] = String(raw[i + 1]);
    return result;
  }
  if (raw && typeof raw === 'object') return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, String(value)]));
  return {};
}

export async function readTvJob(id: string): Promise<TvJob | null> {
  const raw = hashToObject(await redisCommand('HGETALL', keys(id).meta));
  if (!raw.id) return null;
  return {
    id: raw.id, status: raw.status as JobStatus, total: Number(raw.total), processed: Number(raw.processed),
    active: Number(raw.active), inactive: Number(raw.inactive), unknown: Number(raw.unknown), errors: Number(raw.errors), generation: Number(raw.generation),
    createdAt: raw.createdAt, updatedAt: raw.updatedAt, finishedAt: raw.finishedAt,
  };
}

export async function latestTvJob(offset: number): Promise<{ job: TvJob | null; results: JobResult[] }> {
  const id = await redisCommand<string | null>('GET', latestKey);
  if (!id) return { job: null, results: [] };
  const job = await readTvJob(id);
  if (!job) return { job: null, results: [] };
  const rows = await redisCommand<string[]>('LRANGE', keys(id).results, offset, offset + 249);
  return { job, results: rows.map(row => JSON.parse(row) as JobResult) };
}

const commitScript = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if tonumber(redis.call('HGET', KEYS[2], 'processed') or '-1') ~= tonumber(ARGV[2]) then return 0 end
if redis.call('GET', KEYS[4]) ~= ARGV[5] or redis.call('HGET', KEYS[2], 'generation') ~= ARGV[7] then return 0 end
local status = redis.call('HGET', KEYS[2], 'status')
if status ~= 'pending' and status ~= 'processing' then return 0 end
local results = cjson.decode(ARGV[3])
for _, result in ipairs(results) do
  redis.call('RPUSH', KEYS[3], cjson.encode(result))
  redis.call('HINCRBY', KEYS[2], result.result.status, 1)
end
local processed = redis.call('HINCRBY', KEYS[2], 'processed', #results)
local total = tonumber(redis.call('HGET', KEYS[2], 'total'))
redis.call('HSET', KEYS[2], 'updatedAt', ARGV[4])
if processed == total then
  redis.call('HSET', KEYS[2], 'status', 'completed', 'finishedAt', ARGV[4])
  if redis.call('GET', KEYS[4]) == ARGV[5] then redis.call('DEL', KEYS[4]) end
else
  redis.call('HSET', KEYS[2], 'status', 'processing')
end
redis.call('EXPIRE', KEYS[2], ARGV[6])
redis.call('EXPIRE', KEYS[3], ARGV[6])
redis.call('EXPIRE', KEYS[5], ARGV[6])
if processed < total then redis.call('EXPIRE', KEYS[4], ARGV[6]) end
redis.call('EXPIRE', KEYS[6], ARGV[6])
return processed
`;

async function checkItem(item: JobItem): Promise<JobResult> {
  const token = randomUUID();
  const cacheKey = `m3ua:availability:${item.id}`;
  if (!await acquireItemCheck(cacheKey, token)) throw new Error('Canal ocupado.');
  let lease = false;
  try {
    lease = await acquireCheck(token);
    if (!lease) throw new Error('Límite de comprobaciones alcanzado.');
    const result = await checkStream(item.url);
    await redisCommand('SET', cacheKey, JSON.stringify(result), 'EX', result.status === 'active' ? 900 : result.status === 'inactive' ? 3600 : 120);
    return { id: item.id, result };
  } finally {
    if (lease) await releaseCheck(token);
    await releaseItemCheck(cacheKey, token);
  }
}

export async function runTvBatch(id: string, offset: number, generation: number): Promise<void> {
  const key = keys(id);
  const token = randomUUID();
  if (await redisCommand('SET', key.lock, token, 'NX', 'PX', 55000) !== 'OK') throw new Error('Trabajo ocupado.');
  let next: number | undefined;
  try {
    const job = await readTvJob(id);
    if (!job || job.status === 'completed' || job.status === 'failed') return;
    if (job.generation !== generation) return;
    if (offset > job.processed) throw new Error('Lote fuera de orden.');
    if (offset < job.processed) {
      next = job.processed;
    } else {
      const raw = await redisCommand<string | null>('HGET', key.items, Math.floor(offset / chunkSize));
      if (!raw) throw new Error('No se encontró el lote.');
      const chunk = JSON.parse(raw) as JobItem[];
      const configured = Number(process.env.TV_CHECK_BATCH_SIZE || 2);
      const size = Number.isInteger(configured) ? Math.min(2, Math.max(1, configured)) : 2;
      const batch = chunk.slice(offset % chunkSize, offset % chunkSize + size);
      if (!batch.length) throw new Error('Lote vacío.');
      const results = await Promise.all(batch.map(checkItem));
      const processed = await redisCommand<number>('EVAL', commitScript, 6, key.lock, key.meta, key.results, activeKey, key.items, latestKey,
        token, offset, JSON.stringify(results), new Date().toISOString(), id, ttl, generation);
      if (!processed) throw new Error('No se pudo confirmar el lote.');
      if (processed < job.total) next = processed;
    }
  } finally {
    await redisCommand('EVAL', "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0", 1, key.lock, token);
  }
  if (next !== undefined) await publishBatch(id, next, generation);
}

export async function failTvJob(id: string, offset: number, generation: number): Promise<void> {
  const key = keys(id);
  await redisCommand('EVAL', `
local status = redis.call('HGET', KEYS[1], 'status')
local processed = tonumber(redis.call('HGET', KEYS[1], 'processed') or '-1')
if (status == 'pending' or status == 'processing') and processed <= tonumber(ARGV[2]) and redis.call('HGET', KEYS[1], 'generation') == ARGV[4] then
  redis.call('HSET', KEYS[1], 'status', 'failed', 'updatedAt', ARGV[3], 'finishedAt', ARGV[3])
  redis.call('HINCRBY', KEYS[1], 'errors', 1)
  if redis.call('GET', KEYS[2]) == ARGV[1] then redis.call('DEL', KEYS[2]) end
end
return 1
`, 2, key.meta, activeKey, id, offset, new Date().toISOString(), generation);
}

export async function retryTvJob(id: string): Promise<void> {
  const key = keys(id);
  const job = await readTvJob(id);
  if (!job || job.status !== 'failed') throw new Error('El trabajo no está disponible para reintentar.');
  const resumed = await redisCommand<number>('EVAL', `
if redis.call('EXISTS', KEYS[1]) == 1 or redis.call('HGET', KEYS[2], 'status') ~= 'failed' then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
redis.call('SET', KEYS[3], ARGV[1], 'EX', ARGV[2])
redis.call('HSET', KEYS[2], 'status', 'pending', 'updatedAt', ARGV[3], 'finishedAt', '')
redis.call('HINCRBY', KEYS[2], 'generation', 1)
return 1
`, 3, activeKey, key.meta, latestKey, id, ttl, new Date().toISOString());
  if (!resumed) throw new Error('Ya hay una comprobación en curso.');
  try { await publishBatch(id, job.processed, job.generation + 1); }
  catch (error) { await failTvJob(id, job.processed, job.generation + 1); throw error; }
}

export function validJobMessage(value: unknown): value is { id: string; offset: number; generation: number } {
  if (!value || typeof value !== 'object') return false;
  const data = value as { id?: unknown; offset?: unknown; generation?: unknown };
  return typeof data.id === 'string' && jobIdPattern.test(data.id) && Number.isSafeInteger(data.offset) && Number(data.offset) >= 0 &&
    Number.isSafeInteger(data.generation) && Number(data.generation) >= 0;
}
