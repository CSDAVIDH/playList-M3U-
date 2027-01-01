import 'server-only';

import { PostgresError } from 'postgres';

export function sanitizedPostgresError(error: unknown): string | null {
  if (!(error instanceof PostgresError)) return null;
  const code = /^[0-9A-Z]{5}$/.test(error.code) ? ` (${error.code})` : '';
  return `Falló el almacenamiento PostgreSQL${code}.`;
}
