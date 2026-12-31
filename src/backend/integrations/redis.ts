import 'server-only';

export async function redisCommand<T>(...command: (string | number)[]): Promise<T> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Falta configurar Upstash Redis.');
  const endpoint = new URL(url);
  if (endpoint.protocol !== 'https:') throw new Error('La URL de Upstash debe usar HTTPS.');
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
    cache: 'no-store',
    signal: AbortSignal.timeout(4000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`Upstash respondió HTTP ${response.status}`);
  const body: { result?: T; error?: string } = await response.json();
  if (body.error) throw new Error(`Upstash: ${body.error}`);
  return body.result as T;
}

const acquireScript = `
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[1]) then return 0 end
redis.call('ZADD', KEYS[1], now + 30000, ARGV[2])
redis.call('PEXPIRE', KEYS[1], 60000)
return 1
`;

export async function acquireCheck(token: string): Promise<boolean> {
  return (await redisCommand<number>('EVAL', acquireScript, 1, 'm3ua:checks:leases', 3, token)) === 1;
}

export async function releaseCheck(token: string): Promise<void> {
  await redisCommand('ZREM', 'm3ua:checks:leases', token);
}

export async function acquireItemCheck(key: string, token: string): Promise<boolean> {
  return (await redisCommand<string | null>('SET', `${key}:lock`, token, 'NX', 'PX', 30000)) === 'OK';
}

export async function releaseItemCheck(key: string, token: string): Promise<void> {
  await redisCommand('EVAL', `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`, 1, `${key}:lock`, token);
}
