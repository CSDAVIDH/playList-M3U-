import 'server-only';

import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import type { AuditSummary } from '../../shared/types/auditSummary';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000;
}

export function parseAuditSummary(value: unknown): AuditSummary {
  const keys = ['version', 'generatedAt', 'totalEntries', 'priorPending', 'mediaType', 'confidence',
    'catalogUrlEntries', 'catalogIdentifierEntries', 'identifierConflicts', 'pendingActivity'];
  if (!record(value) || !exactKeys(value, keys) || value.version !== 1 ||
      typeof value.generatedAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value.generatedAt) ||
      !Number.isFinite(Date.parse(value.generatedAt)) ||
      !count(value.totalEntries) || !count(value.priorPending) || !count(value.catalogUrlEntries) ||
      !count(value.catalogIdentifierEntries) || !count(value.identifierConflicts) || !count(value.pendingActivity) ||
      !record(value.mediaType) || !exactKeys(value.mediaType, ['tv', 'radio', 'undetermined']) ||
      !count(value.mediaType.tv) || !count(value.mediaType.radio) || !count(value.mediaType.undetermined) ||
      !record(value.confidence) || !exactKeys(value.confidence, ['high', 'medium', 'low']) ||
      !count(value.confidence.high) || !count(value.confidence.medium) || !count(value.confidence.low) ||
      value.mediaType.tv + value.mediaType.radio + value.mediaType.undetermined !== value.totalEntries ||
      value.confidence.high + value.confidence.medium + value.confidence.low !== value.totalEntries ||
      value.priorPending > value.totalEntries || value.catalogUrlEntries > value.totalEntries ||
      value.catalogIdentifierEntries > value.totalEntries || value.pendingActivity > value.totalEntries) {
    throw new Error('El resumen de auditoría no es válido.');
  }
  return {
    version: 1, generatedAt: value.generatedAt, totalEntries: value.totalEntries, priorPending: value.priorPending,
    mediaType: { tv: value.mediaType.tv, radio: value.mediaType.radio, undetermined: value.mediaType.undetermined },
    confidence: { high: value.confidence.high, medium: value.confidence.medium, low: value.confidence.low },
    catalogUrlEntries: value.catalogUrlEntries, catalogIdentifierEntries: value.catalogIdentifierEntries,
    identifierConflicts: value.identifierConflicts, pendingActivity: value.pendingActivity,
  };
}

export async function readAuditSummary(): Promise<AuditSummary> {
  const path = process.env.M3UA_AUDIT_SUMMARY_FILE;
  if (!path || !isAbsolute(path)) throw new Error('El resumen de auditoría no está configurado.');
  const [filePath, projectPath] = await Promise.all([realpath(path), realpath(process.cwd())]);
  const within = relative(projectPath, filePath);
  if (!within || (within !== '..' && !within.startsWith(`..${sep}`) && !isAbsolute(within))) {
    throw new Error('El resumen debe estar fuera del proyecto.');
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 65536 || (stat.mode & 0o077) !== 0 ||
        typeof process.getuid !== 'function' || stat.uid !== process.getuid()) {
      throw new Error('El resumen no es un archivo privado del servidor.');
    }
    const bytes = Buffer.alloc(65537);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead > 65536) throw new Error('El resumen supera el tamaño permitido.');
    return parseAuditSummary(JSON.parse(bytes.subarray(0, bytesRead).toString('utf8')));
  } finally { await file.close(); }
}
