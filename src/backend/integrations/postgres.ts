import 'server-only';

import { createHash } from 'node:crypto';
import postgres from 'postgres';

type ConnectionKind = 'pooled' | 'direct';
type Environment = Readonly<Record<string, string | undefined>>;

export class PostgresError extends Error {}

export function postgresConnectionError(error: unknown): PostgresError {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (typeof code === 'string' && [
    'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT',
    'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CHANNEL_BINDING_REQUIRED',
  ].includes(code)) {
    return new PostgresError('Falló la validación TLS o channel binding de PostgreSQL.');
  }
  return new PostgresError('Falló la conexión, autenticación o lectura de PostgreSQL.');
}

export function postgresConfig(kind: ConnectionKind, env: Environment = process.env): postgres.Options {
  const deployment = env.M3UA_DB_ENV;
  if (deployment !== 'local' && deployment !== 'production') {
    throw new PostgresError('M3UA_DB_ENV debe ser local o production; preview no está habilitado.');
  }
  if (env.VERCEL_ENV && (env.VERCEL_ENV !== 'production' || deployment !== 'production')) {
    throw new PostgresError('PostgreSQL no está habilitado para este entorno de Vercel.');
  }
  if (env.NODE_ENV === 'production' && env.VERCEL_ENV !== 'production') {
    throw new PostgresError('El proceso de producción requiere VERCEL_ENV=production.');
  }
  if (deployment === 'local' && env.NODE_ENV === 'production') {
    throw new PostgresError('La conexión local no está permitida en NODE_ENV=production.');
  }

  const aliasKey = kind === 'pooled' ? 'M3UA_DATABASE_URL_ENV' : 'M3UA_DATABASE_DIRECT_URL_ENV';
  const defaultName = kind === 'pooled' ? 'DATABASE_URL' : 'DATABASE_URL_UNPOOLED';
  const name = env[aliasKey] === undefined ? defaultName : env[aliasKey];
  if (!name || !/^[A-Z_][A-Z0-9_]*$/.test(name) || name.startsWith('NEXT_PUBLIC_')) {
    throw new PostgresError(`Alias de PostgreSQL inválido: ${aliasKey}.`);
  }
  const value = env[name];
  if (value === undefined) throw new PostgresError(`Falta la variable de conexión seleccionada por ${aliasKey}.`);
  if (!value.trim()) throw new PostgresError(`La variable de conexión seleccionada por ${aliasKey} está vacía.`);

  let url: URL;
  try { url = new URL(value); }
  catch { throw new PostgresError('La URL de PostgreSQL no es válida.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.username || !url.password ||
      !url.hostname || !url.pathname.slice(1) || url.hash || value !== value.trim()) {
    throw new PostgresError('La URL de PostgreSQL no es válida.');
  }
  const keys = [...url.searchParams.keys()];
  if (keys.some(key => !['sslmode', 'channel_binding'].includes(key)) ||
      new Set(keys).size !== keys.length) {
    throw new PostgresError('La URL de PostgreSQL contiene parámetros no admitidos.');
  }
  const channelBinding = url.searchParams.get('channel_binding');
  if (channelBinding !== null && channelBinding !== 'require' && channelBinding !== 'prefer') {
    throw new PostgresError('El parámetro channel_binding de PostgreSQL no es válido.');
  }
  const sslmode = url.searchParams.get('sslmode');
  if (deployment === 'local') {
    if (url.hostname !== '127.0.0.1' || url.port !== '5433' || url.username !== 'm3ua' ||
        url.pathname !== '/m3ua' || (sslmode !== null && sslmode !== 'disable') || channelBinding !== null) {
      throw new PostgresError('La conexión local debe apuntar exclusivamente a M3UA en 127.0.0.1:5433.');
    }
  } else {
    const firstLabel = url.hostname.split('.')[0];
    if (!url.hostname.endsWith('.neon.tech') || (url.port && url.port !== '5432') ||
        (kind === 'pooled' ? !firstLabel.endsWith('-pooler') : firstLabel.endsWith('-pooler'))) {
      throw new PostgresError('La conexión debe usar el endpoint Neon correspondiente.');
    }
    if (sslmode !== 'require' && sslmode !== 'verify-full') {
      throw new PostgresError('Neon requiere sslmode=require o sslmode=verify-full.');
    }
  }
  let user: string;
  let password: string;
  let database: string;
  try {
    user = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
    database = decodeURIComponent(url.pathname.slice(1));
  } catch {
    throw new PostgresError('La URL de PostgreSQL no es válida.');
  }
  if (!user || !password || !database || database.includes('/')) throw new PostgresError('La URL de PostgreSQL no es válida.');

  return {
    host: url.hostname, port: Number(url.port || 5432), username: user, password, database,
    ssl: deployment === 'production' ? { rejectUnauthorized: true } : false,
    channel_binding: deployment === 'production' ? (channelBinding === 'require' ? 'require' : 'prefer') : 'disable',
    max: kind === 'pooled' ? 3 : 1,
    connect_timeout: 10,
    idle_timeout: 10,
    queue_timeout: 10,
    query_timeout: 15,
    prepare: false,
    debug: false,
    connection: { application_name: 'm3ua' },
    onnotice: false,
    unref_sockets: true,
  };
}

type PoolEntry = { sql: postgres.Sql; fingerprint: string };
const globalPools = globalThis as typeof globalThis & { m3uaPostgresPools?: Map<ConnectionKind, PoolEntry> };
const pools = globalPools.m3uaPostgresPools ??= new Map();

export function postgresPool(kind: ConnectionKind = 'pooled'): postgres.Sql {
  const config = postgresConfig(kind);
  const fingerprint = createHash('sha256').update(JSON.stringify(config)).digest('hex');
  const existing = pools.get(kind);
  if (existing) {
    if (existing.fingerprint !== fingerprint) throw new PostgresError('Cambió la configuración PostgreSQL; reinicia el proceso.');
    return existing.sql;
  }
  const sql = postgres(config);
  pools.set(kind, { sql, fingerprint });
  return sql;
}

export async function closePostgresPools(): Promise<void> {
  const current = [...pools.values()];
  pools.clear();
  await Promise.all(current.map(entry => entry.sql.end({ timeout: 5 })));
}
