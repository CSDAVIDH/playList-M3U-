const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const postgres = require('postgres').default;

const migrations = [
  { version: '0001_relational_schema', file: '../migrations/0001_relational_schema.sql',
    test: '../tests/postgresql-schema.integration.sql' },
  { version: '0002_catalog_roles', file: '../migrations/0002_catalog_roles.sql',
    test: '../tests/postgresql-roles.integration.sql' },
  { version: '0003_import_artifacts', file: '../migrations/0003_import_artifacts.sql',
    test: '../tests/postgresql-artifacts.integration.sql' },
  { version: '0004_evidence_locks', file: '../migrations/0004_evidence_locks.sql',
    test: '../tests/postgresql-locks.integration.sql' },
];
const backups = [
  { name: 'm3ua-pre-phase4-20261231.dump', hash: '735aef6f48a2e80bbb20c86fcf0ef1cc8ad58c20346acb029c06478a24155ebb' },
  { name: 'm3ua-pre-phase5-20261231.dump', hash: 'dcbfb6b5edd9dbbc0ea6be980f38211245f2d4d2b1acb1f55eea2a532c7474ba' },
];

class LocalMigrationError extends Error {}

function command(args, options = {}) {
  const result = spawnSync('docker', args, { encoding: 'utf8', ...options });
  if (result.error || result.status !== 0) throw new LocalMigrationError('No se pudo verificar Docker o el respaldo.');
  return result.stdout.trim();
}

function identity() {
  const info = JSON.parse(command(['inspect', 'm3ua-postgres']));
  const c = info[0];
  const ports = c?.NetworkSettings?.Ports?.['5432/tcp'];
  if (c?.Name !== '/m3ua-postgres' || !c.State.Running || ports?.length !== 1 ||
      ports[0].HostIp !== '127.0.0.1' || ports[0].HostPort !== '5433') {
    throw new LocalMigrationError('El contenedor o su puerto no coinciden con el destino autorizado.');
  }
  const result = command(['exec', 'm3ua-postgres', 'psql', '-X', '-U', 'm3ua', '-d', 'm3ua', '-v',
    'ON_ERROR_STOP=1', '-Atc',
    "SELECT current_database(), current_user, current_setting('server_version'), system_identifier::text FROM pg_control_system()"]);
  const [database, user, version, system] = result.split('|');
  if (database !== 'm3ua' || user !== 'm3ua' || version !== '16.15' || !/^\d+$/.test(system)) {
    throw new LocalMigrationError('La identidad interna de PostgreSQL no coincide.');
  }
  return { system, ips: Object.values(c.NetworkSettings.Networks).map(network => network.IPAddress) };
}

function stagingIntegration(systemId) {
  const directory = mkdtempSync(path.join(tmpdir(), 'm3ua-staging-test-'));
  try {
    const compile = spawnSync(process.execPath, [
      require.resolve('typescript/bin/tsc'), 'tests/catalogStaging.integration.ts',
      '--module', 'commonjs', '--target', 'es2022', '--skipLibCheck', '--esModuleInterop', '--resolveJsonModule',
      '--outDir', directory,
    ], { stdio: 'inherit' });
    if (compile.error || compile.status !== 0) throw new LocalMigrationError('No se pudo compilar la prueba de staging.');
    const result = spawnSync(process.execPath, [
      '--conditions=react-server', path.join(directory, 'tests/catalogStaging.integration.js'),
    ], {
      stdio: 'inherit',
      env: { ...process.env, M3UA_TEST_SYSTEM_ID: systemId,
        NODE_PATH: [path.join(process.cwd(), 'node_modules'), process.env.NODE_PATH].filter(Boolean).join(path.delimiter) },
    });
    if (result.error || result.status !== 0) throw new LocalMigrationError('Falló la prueba local de staging.');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function main() {
  if (process.argv.length !== 3 || !['--verify-only', '--apply', '--test', '--test-concurrency', '--test-staging'].includes(process.argv[2])) {
    throw new LocalMigrationError('Uso: migrate-postgres-local.cjs --verify-only|--apply|--test|--test-concurrency|--test-staging');
  }
  if (process.env.M3UA_DB_ENV !== 'local' || process.env.VERCEL_ENV || process.env.NODE_ENV === 'production') {
    throw new LocalMigrationError('Solo se permite el entorno local.');
  }
  for (const backup of backups) {
    const bytes = readFileSync(path.join(process.env.HOME || '', '.local/share/m3ua/backups', backup.name));
    if (createHash('sha256').update(bytes).digest('hex') !== backup.hash) throw new LocalMigrationError('Un respaldo no coincide.');
    command(['exec', '-i', 'm3ua-postgres', 'pg_restore', '--list'], { input: bytes });
  }
  const container = identity();
  let u;
  try { u = new URL(process.env.DATABASE_URL_UNPOOLED || ''); }
  catch { throw new LocalMigrationError('La URL directa local no es válida.'); }
  if (!['postgres:', 'postgresql:'].includes(u.protocol) || u.hostname !== '127.0.0.1' ||
      u.port !== '5433' || u.username !== 'm3ua' || u.pathname !== '/m3ua' || !u.password ||
      u.hash || [...u.searchParams.keys()].some(key => key !== 'sslmode') ||
      u.searchParams.getAll('sslmode').length > 1 || ![null, 'disable'].includes(u.searchParams.get('sslmode'))) {
    throw new LocalMigrationError('La URL directa no corresponde al destino local autorizado.');
  }
  const entries = migrations.map(entry => {
    const content = readFileSync(path.join(__dirname, entry.file), 'utf8');
    return { ...entry, content, checksum: createHash('sha256').update(content).digest('hex'),
      tests: readFileSync(path.join(__dirname, entry.test), 'utf8') };
  });
  const sql = postgres(u.toString(), { max: 3, connect_timeout: 5, idle_timeout: 5, ssl: false, prepare: false, onnotice: () => {} });
  const rollback = new Error('Verificación revertida');
  let applied = false;
  try {
    const [target] = await sql`SELECT current_database() AS database, current_user AS username,
      current_setting('server_version') AS version, host(inet_server_addr()) AS ip,
      inet_server_port() AS port, (SELECT system_identifier::text FROM pg_control_system()) AS system`;
    if (target.database !== 'm3ua' || target.username !== 'm3ua' || target.version !== '16.15' ||
        target.port !== 5432 || target.system !== container.system || !container.ips.includes(target.ip)) {
      throw new LocalMigrationError('El servidor TCP no es el contenedor autorizado.');
    }
    if (process.argv[2] === '--test-concurrency' || process.argv[2] === '--test-staging') {
      for (const entry of entries) {
        const rows = await sql`SELECT checksum FROM schema_migrations WHERE version = ${entry.version}`;
        if (rows.length !== 1 || rows[0].checksum !== entry.checksum) throw new LocalMigrationError('Una migración no coincide.');
      }
      if (process.argv[2] === '--test-staging') {
        stagingIntegration(container.system);
        return;
      }
      const concurrency = require('../tests/postgresql-concurrency.integration.cjs');
      await concurrency.testConcurrentRollback(sql);
      console.log('Bloqueo concurrente de URL y rollback de ambas transacciones: correctos.');
      await concurrency.testStationAttemptLocks(sql, entries[0].content);
      console.log('Bloqueos estación-intento, revisiones y revocación concurrente: correctos; esquema sintético eliminado.');
      return;
    }
    try {
      await sql.begin(async tx => {
        await tx`SELECT pg_advisory_xact_lock(174419425, 1)`;
        await tx`CREATE TABLE IF NOT EXISTS schema_migrations (
          version text PRIMARY KEY, checksum text NOT NULL CHECK (length(checksum) = 64),
          applied_at timestamptz NOT NULL DEFAULT now())`;
        for (const entry of entries) {
          const rows = await tx`SELECT checksum FROM schema_migrations WHERE version = ${entry.version}`;
          if (rows.length) {
            if (rows[0].checksum !== entry.checksum) throw new LocalMigrationError('Una migración aplicada tiene un checksum distinto.');
          } else {
            if (process.argv[2] === '--test') throw new LocalMigrationError('Falta una migración aplicada para probar.');
            await tx.unsafe(entry.content).simple();
            await tx`INSERT INTO schema_migrations (version,checksum) VALUES (${entry.version},${entry.checksum})`;
            applied = true;
          }
        }
        if (!applied && process.argv[2] === '--apply') {
          console.log('Migraciones ya aplicadas; checksums correctos, sin cambios.');
          return;
        }
        for (const entry of entries) {
          try {
            await tx.savepoint(async testTx => {
              await testTx.unsafe(entry.tests).simple();
              throw rollback;
            });
          } catch (error) {
            if (error !== rollback) throw error;
          }
          console.log(`Pruebas ${entry.version} aprobadas; datos sintéticos revertidos.`);
        }
        if (process.argv[2] === '--test') return;
        if (process.argv[2] === '--verify-only') throw rollback;
      });
      if (applied) console.log('Migraciones aplicadas en transacción; checksums registrados.');
    } catch (error) {
      if (error === rollback) console.log('Migración validada en transacción revertida.');
      else throw error;
    }
  } finally {
    await sql.end();
  }
}

main().catch(error => {
  if (error instanceof LocalMigrationError) console.error(error.message);
  else if (error && typeof error.code === 'string' && /^[A-Z0-9_]{1,30}$/.test(error.code)) {
    console.error(`Falló la migración local (código ${error.code}).`);
  } else console.error('Falló la migración local.');
  process.exitCode = 1;
});
