import { readFile } from 'node:fs/promises';
import { closePostgresPools, postgresPool, PostgresError } from '../src/backend/integrations/postgres';
import { CatalogImportError, CatalogImportRepository } from '../src/backend/persistence/catalogImportRepository';
import { CatalogStagingError } from '../src/backend/persistence/catalogStagingRepository';

async function main(): Promise<void> {
  if (process.env.M3UA_DB_ENV !== 'local' || process.env.VERCEL_ENV || process.env.NODE_ENV === 'production') {
    throw new Error('La importación solo está permitida en PostgreSQL local.');
  }
  const repository = new CatalogImportRepository(postgresPool());
  for (const path of ['data/live-tv.json', 'data/radio.json']) {
    const result = await repository.import(await readFile(path));
    console.log(`${result.kind}: ${result.count} registros, ${result.created ? 'incorporados' : 'ya incorporados'}, sin publicar.`);
  }
}

main().catch(error => {
  console.error(error instanceof CatalogImportError || error instanceof CatalogStagingError || error instanceof PostgresError
    ? error.message : 'No se pudo importar el catálogo.');
  process.exitCode = 1;
}).finally(async () => {
  try { await closePostgresPools(); }
  catch { console.error('No se pudieron cerrar las conexiones PostgreSQL.'); process.exitCode = 1; }
});
