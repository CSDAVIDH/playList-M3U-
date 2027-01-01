import 'server-only';

import { NextResponse } from 'next/server';
import { requireAdmin } from '../../auth/requireAdmin';
import { privateIndividuals } from '../../services/individualSeeds';
import { postgresPool } from '../../integrations/postgres';
import { CatalogRecordsRepository } from '../../persistence/catalogRecordsRepository';

export async function GET(request: Request) {
  const denied = await requireAdmin(request);
  if (denied) return denied;
  try {
    const stations = await new CatalogRecordsRepository(postgresPool()).listImported();
    const vod = privateIndividuals().filter(record => record.type === 'movies' || record.type === 'series');
    return NextResponse.json({ records: [...stations, ...vod] });
  } catch {
    console.error('No se pudieron leer los registros administrativos.');
    return NextResponse.json({ error: 'No se pudieron leer los registros administrativos.' }, { status: 503 });
  }
}
