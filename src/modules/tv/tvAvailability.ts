import type { Availability } from '../../shared/availability';

export type TvStatus = 'active' | 'inactive' | 'pending';
export type TvEntry = {
  status: TvStatus;
  statusAt?: string;
  checkedAt?: string;
  detail: string;
  lastSuccessAt?: string;
  lastPlayedAt?: string;
  consecutiveFailures?: number;
  consecutiveUnreachableChecks?: number;
  lastError?: string;
  durationMs?: number;
};
export type TvAvailability = Record<string, TvEntry>;
export const tvAvailabilityKey = 'm3ua-tv-availability-v1';

const latest = (a?: string, b?: string) => !a || (b && b > a) ? b : a;
const validOptionalDate = (value: unknown) =>
  value === undefined || (typeof value === 'string' && Number.isFinite(Date.parse(value)));

export function mergeTvResult(previous: TvEntry | undefined, result: Availability): TvEntry {
  if (previous?.checkedAt && previous.checkedAt >= result.checkedAt) return previous;
  const unreachableChecks = result.failureKind === 'unreachable' ? (previous?.consecutiveUnreachableChecks || 0) + 1 : 0;
  const status = result.status === 'unknown' ? (unreachableChecks >= 2 ? 'inactive' : undefined) : result.status;
  const newerEvidence = !previous?.statusAt || previous.statusAt <= result.checkedAt;
  return {
    ...previous,
    status: status && newerEvidence ? status : previous?.status || 'pending',
    statusAt: status && newerEvidence ? result.checkedAt : previous?.statusAt,
    checkedAt: result.checkedAt,
    detail: result.detail,
    durationMs: result.durationMs,
    lastSuccessAt: result.status === 'active' ? latest(previous?.lastSuccessAt, result.checkedAt) : previous?.lastSuccessAt,
    consecutiveFailures: result.status === 'active' ? 0 : (previous?.consecutiveFailures || 0) + 1,
    consecutiveUnreachableChecks: unreachableChecks,
    lastError: result.status === 'active' ? previous?.lastError : result.detail,
  };
}

export function confirmTvPlayback(previous: TvEntry | undefined, playedAt: string): TvEntry {
  if (previous?.lastPlayedAt && previous.lastPlayedAt >= playedAt) return previous;
  const newerEvidence = !previous?.statusAt || previous.statusAt <= playedAt;
  return {
    ...previous,
    status: newerEvidence ? 'active' : previous?.status || 'pending',
    statusAt: newerEvidence ? playedAt : previous?.statusAt,
    detail: previous?.detail || 'Reproducción confirmada en este navegador.',
    lastPlayedAt: playedAt,
    consecutiveFailures: newerEvidence ? 0 : previous?.consecutiveFailures,
    consecutiveUnreachableChecks: newerEvidence ? 0 : previous?.consecutiveUnreachableChecks,
  };
}

export function readTvAvailability(raw: string | null): TvAvailability {
  if (raw === null) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || !('version' in parsed) || (parsed.version !== 1 && parsed.version !== 2) ||
      !('entries' in parsed) || !parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
    throw new Error('Los estados guardados de TV tienen un formato inválido.');
  }
  const entries: TvAvailability = {};
  for (const [id, value] of Object.entries(parsed.entries)) {
    if (!/^[a-f0-9]{64}$/.test(id) || !value || typeof value !== 'object' ||
        !('status' in value) || !['active', 'inactive', 'unknown', 'pending'].includes(String(value.status)) ||
        !('detail' in value) || typeof value.detail !== 'string' ||
        ('checkedAt' in value && !validOptionalDate(value.checkedAt)) ||
        ('statusAt' in value && !validOptionalDate(value.statusAt)) ||
        ('lastSuccessAt' in value && !validOptionalDate(value.lastSuccessAt)) ||
        ('lastPlayedAt' in value && !validOptionalDate(value.lastPlayedAt)) ||
        ('consecutiveFailures' in value && value.consecutiveFailures !== undefined && (!Number.isSafeInteger(value.consecutiveFailures) || Number(value.consecutiveFailures) < 0)) ||
        ('consecutiveUnreachableChecks' in value && value.consecutiveUnreachableChecks !== undefined && (!Number.isSafeInteger(value.consecutiveUnreachableChecks) || Number(value.consecutiveUnreachableChecks) < 0)) ||
        ('lastError' in value && value.lastError !== undefined && typeof value.lastError !== 'string') ||
        ('durationMs' in value && value.durationMs !== undefined && (typeof value.durationMs !== 'number' || !Number.isFinite(value.durationMs) || value.durationMs < 0))) {
      throw new Error('Los estados guardados de TV contienen un registro inválido.');
    }
    const checkedAt = 'checkedAt' in value && typeof value.checkedAt === 'string' ? value.checkedAt : undefined;
    const lastPlayedAt = 'lastPlayedAt' in value && typeof value.lastPlayedAt === 'string' ? value.lastPlayedAt : undefined;
    const status: TvStatus = (value.status === 'active' && (checkedAt || lastPlayedAt)) || (value.status === 'inactive' && checkedAt)
      ? value.status : 'pending';
    const statusAt = status === 'pending' ? undefined
      : 'statusAt' in value && typeof value.statusAt === 'string' ? value.statusAt : latest(checkedAt, lastPlayedAt);
    entries[id] = {
      status, statusAt, checkedAt, detail: value.detail,
      ...('lastSuccessAt' in value && typeof value.lastSuccessAt === 'string' ? { lastSuccessAt: value.lastSuccessAt } : {}),
      ...(lastPlayedAt ? { lastPlayedAt } : {}),
      ...('consecutiveFailures' in value && typeof value.consecutiveFailures === 'number' ? { consecutiveFailures: value.consecutiveFailures } : {}),
      ...('consecutiveUnreachableChecks' in value && typeof value.consecutiveUnreachableChecks === 'number' ? { consecutiveUnreachableChecks: value.consecutiveUnreachableChecks } : {}),
      ...('lastError' in value && typeof value.lastError === 'string' ? { lastError: value.lastError } : {}),
      ...('durationMs' in value && typeof value.durationMs === 'number' ? { durationMs: value.durationMs } : {}),
    };
  }
  return entries;
}

export function combineStoredTvAvailability(stored: TvAvailability, current: TvAvailability): TvAvailability {
  const combined = { ...stored };
  for (const [id, result] of Object.entries(current)) {
    const old = combined[id];
    if (!old) { combined[id] = result; continue; }
    const checks = (result.checkedAt || '') >= (old.checkedAt || '') ? result : old;
    const evidence = (result.statusAt || '') >= (old.statusAt || '') ? result : old;
    const playbackAfterCheck = evidence.status === 'active' && evidence.lastPlayedAt === evidence.statusAt &&
      !!evidence.lastPlayedAt && evidence.lastPlayedAt > (checks.checkedAt || '');
    combined[id] = {
      ...checks,
      status: evidence.status,
      statusAt: evidence.statusAt,
      lastSuccessAt: latest(old.lastSuccessAt, result.lastSuccessAt),
      lastPlayedAt: latest(old.lastPlayedAt, result.lastPlayedAt),
      lastError: checks.lastError || old.lastError || result.lastError,
      ...(playbackAfterCheck ? { consecutiveFailures: 0, consecutiveUnreachableChecks: 0 } : {}),
    };
  }
  return combined;
}
