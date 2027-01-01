import { closePostgresPools, postgresConnectionError, postgresPool, PostgresError } from '../src/backend/integrations/postgres';

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== '--direct')) throw new PostgresError('Uso: check:postgres [--direct].');
  const sql = postgresPool(args[0] === '--direct' ? 'direct' : 'pooled');
  try {
    const result = await sql.begin('read only', async transaction => transaction<{
      value: number; version: string; database: string; username: string; read_only: string;
    }[]>`SELECT 1 AS value, current_setting('server_version') AS version,
        current_database() AS database, current_user AS username,
        current_setting('transaction_read_only') AS read_only`);
    if (result[0]?.value !== 1 || result[0]?.read_only !== 'on') throw new Error('Respuesta inesperada.');
    if (process.env.M3UA_DB_ENV === 'local') {
      const { version, database, username } = result[0];
      if (database !== 'm3ua' || username !== 'm3ua' || !/^\d+(?:\.\d+){0,2}$/.test(version)) {
        throw new Error('Datos locales inesperados.');
      }
      console.log(`Conexión local correcta; PostgreSQL ${version}; base ${database}; usuario ${username}; SELECT 1 y transacción de solo lectura correctos.`);
    } else {
      console.log('Conexión Neon correcta; SELECT 1 y transacción de solo lectura correctos.');
    }
  } catch (error) {
    throw postgresConnectionError(error);
  }
}

main().catch(error => {
  console.error(error instanceof PostgresError ? error.message : 'Falló la prueba PostgreSQL.');
  process.exitCode = 1;
}).finally(async () => {
  try { await closePostgresPools(); }
  catch { console.error('No se pudieron cerrar las conexiones PostgreSQL.'); process.exitCode = 1; }
});
