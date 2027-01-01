import 'server-only';

import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

export function privatePath(path: string | undefined, privateMode: boolean): string {
  if (!path || !isAbsolute(path)) throw new Error('El archivo privado no está configurado.');
  const stat = lstatSync(path);
  if (!stat.isFile() || typeof process.getuid !== 'function' || stat.uid !== process.getuid() ||
      (privateMode ? (stat.mode & 0o077) : (stat.mode & 0o022))) {
    throw new Error('El archivo debe ser propiedad del usuario del servidor y no permitir escrituras ajenas.');
  }
  const within = relative(realpathSync(process.cwd()), realpathSync(path));
  if (!within || (within !== '..' && !within.startsWith(`..${sep}`) && !isAbsolute(within))) {
    throw new Error('El archivo debe estar fuera del proyecto.');
  }
  return path;
}

export function openStaging(readOnly: boolean): DatabaseSync {
  const path = privatePath(process.env.M3UA_SOURCE_STAGING_FILE, true);
  const sqlite = process.getBuiltinModule?.('node:sqlite') as typeof import('node:sqlite') | undefined;
  if (!sqlite) throw new Error('SQLite no está disponible en este servidor.');
  const db = new sqlite.DatabaseSync(path, { readOnly });
  try {
    const marker = db.prepare("SELECT value FROM audit_metadata WHERE key='format'").get() as { value: string } | undefined;
    if (marker?.value !== 'm3ua-source-snapshots-v1') throw new Error('Formato de inventario desconocido.');
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
    return db;
  } catch (error) { db.close(); throw error; }
}
