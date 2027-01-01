import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { postgresConfig, postgresConnectionError } from '../src/backend/integrations/postgres';

const local = { M3UA_DB_ENV: 'local', DATABASE_URL: 'postgresql://m3ua:test@127.0.0.1:5433/m3ua?sslmode=disable' };
const production = {
  M3UA_DB_ENV: 'production',
  M3UA_DATABASE_URL_ENV: 'ALMACENAMIENTO_DATABASE_URL',
  M3UA_DATABASE_DIRECT_URL_ENV: 'ALMACENAMIENTO_DATABASE_URL_UNPOOLED',
  ALMACENAMIENTO_DATABASE_URL: 'postgresql://user:test@ep-fake-pooler.region.aws.neon.tech/db?sslmode=require&channel_binding=require',
  ALMACENAMIENTO_DATABASE_URL_UNPOOLED: 'postgresql://user:test@ep-fake.region.aws.neon.tech/db?sslmode=verify-full',
};

test('configura conexión local exclusiva y pool acotado', () => {
  const config = postgresConfig('pooled', local);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 5433);
  assert.equal(config.database, 'm3ua');
  assert.equal(config.ssl, false);
  assert.equal(config.max, 3);
});

test('admite alias Neon y diferencia endpoint con pool de directo', () => {
  const pool = postgresConfig('pooled', production);
  const direct = postgresConfig('direct', production);
  assert.deepEqual(pool.ssl, { rejectUnauthorized: true });
  assert.equal(pool.channel_binding, 'require');
  assert.equal(direct.max, 1);
  assert.throws(() => postgresConfig('direct', { ...production, ALMACENAMIENTO_DATABASE_URL_UNPOOLED: production.ALMACENAMIENTO_DATABASE_URL }));
});

test('rechaza valores ausentes, vacíos, inválidos y TLS inseguro sin revelar secretos', () => {
  const secret = 'secret-not-for-logs';
  for (const env of [
    { M3UA_DB_ENV: 'local' },
    { ...local, DATABASE_URL: '' },
    { ...local, DATABASE_URL: secret },
    { ...local, DATABASE_URL: `postgresql://m3ua:${secret}@example.com:5433/m3ua` },
    { ...production, ALMACENAMIENTO_DATABASE_URL: `postgresql://user:${secret}@ep-fake-pooler.region.aws.neon.tech/db?sslmode=disable` },
    { ...production, ALMACENAMIENTO_DATABASE_URL: production.ALMACENAMIENTO_DATABASE_URL.replace('channel_binding=require', 'channel_binding=disable') },
    { ...local, M3UA_DATABASE_URL_ENV: 'NEXT_PUBLIC_DATABASE_URL' },
  ]) {
    assert.throws(() => postgresConfig('pooled', env), error => error instanceof Error && !error.message.includes(secret));
  }
});

test('bloquea conexiones locales en producción y todo preview', () => {
  assert.throws(() => postgresConfig('pooled', { ...local, NODE_ENV: 'production' }));
  assert.throws(() => postgresConfig('pooled', { ...local, VERCEL_ENV: 'production' }));
  assert.throws(() => postgresConfig('pooled', { ...production, VERCEL_ENV: 'preview' }));
  assert.throws(() => postgresConfig('pooled', { ...production, VERCEL_ENV: 'development' }));
  assert.throws(() => postgresConfig('pooled', { ...production, NODE_ENV: 'production' }));
  assert.doesNotThrow(() => postgresConfig('pooled', { ...production, NODE_ENV: 'production', VERCEL_ENV: 'production' }));
});

test('clasifica errores TLS sin publicar detalles del driver', () => {
  assert.match(postgresConnectionError({ code: 'ERR_TLS_CERT_ALTNAME_INVALID', message: 'secret' }).message, /TLS/);
  assert.doesNotMatch(postgresConnectionError({ code: '28P01', message: 'secret' }).message, /secret/);
});

test('el respaldo conserva los valores originales sin escribir en localStorage', async () => {
  const raw = JSON.stringify([{ id: 'radio', status: 'pending', lastChecked: '2026-01-01T00:00:00.000Z',
    provenance: [{ sourceId: 'original' }], streamAlternatives: [{ url: 'https://example.invalid/radio' }] }]);
  let blob: Blob | undefined;
  let downloaded = false;
  runInNewContext(readFileSync('scripts/export-localstorage.js', 'utf8'), {
    prompt: () => 'Navegador de prueba',
    localStorage: { getItem: (key: string) => key === 'm3ua:individual-content:v1' ? raw : null },
    location: { origin: 'https://example.invalid' },
    navigator: { userAgent: 'test browser' },
    Blob,
    URL: { createObjectURL: (value: Blob) => { blob = value; return 'blob:test'; }, revokeObjectURL: () => {} },
    document: { createElement: () => ({ click: () => { downloaded = true; } }) },
    setTimeout: () => {},
    console: { log: () => {}, error: () => {} },
    Date,
  });
  assert.ok(downloaded && blob);
  const archive = JSON.parse(await blob.text());
  assert.equal(archive.browserLabel, 'Navegador de prueba');
  assert.equal(archive.origin, 'https://example.invalid');
  assert.equal(archive.entries['m3ua:individual-content:v1'], raw);
  assert.equal(archive.entries['m3ua:content-sources:v1'], null);
});

test('la restauración añade solo claves ausentes y conserva las existentes', async () => {
  const existing = JSON.stringify([{ id: 'existing' }]);
  const archived = JSON.stringify([{ id: 'saved', lastChecked: '2026-01-01', provenance: ['source'] }]);
  const data = new Map([['m3ua:individual-content:v1', existing]]);
  const backup = {
    format: 'm3ua-localstorage-backup', version: 1, origin: 'https://example.invalid',
    entries: {
      'm3ua:individual-content:v1': archived, 'm3ua:content-sources:v1': archived,
      'm3ua:json-catalog:v1': null, 'm3ua-tv-availability-v1': null, 'm3ua-tv-sources': null,
    },
  };
  const input: { files: unknown[]; onchange?: () => Promise<void>; click: () => void } = {
    files: [{ size: 100, text: async () => JSON.stringify(backup) }], click: () => {},
  };
  runInNewContext(readFileSync('scripts/restore-localstorage.js', 'utf8'), {
    location: { origin: 'https://example.invalid' },
    document: { createElement: () => input },
    localStorage: { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value) },
    confirm: () => true,
    console: { log: () => {}, error: () => {} },
  });
  assert.ok(input.onchange);
  await input.onchange();
  assert.equal(data.get('m3ua:individual-content:v1'), existing);
  assert.equal(data.get('m3ua:content-sources:v1'), archived);
});

test('la restauración rechaza respaldos de otro origen antes de acceder al almacenamiento', async () => {
  const backup = { format: 'm3ua-localstorage-backup', version: 1, origin: 'https://other.invalid', entries: {} };
  const input: { files: unknown[]; onchange?: () => Promise<void>; click: () => void } = {
    files: [{ size: 100, text: async () => JSON.stringify(backup) }], click: () => {},
  };
  let rejected = false;
  runInNewContext(readFileSync('scripts/restore-localstorage.js', 'utf8'), {
    location: { origin: 'https://example.invalid' },
    document: { createElement: () => input },
    localStorage: { getItem: () => assert.fail('No debe acceder al almacenamiento') },
    console: { error: () => { rejected = true; } },
  });
  assert.ok(input.onchange);
  await input.onchange();
  assert.ok(rejected);
});
