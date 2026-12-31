export type AvailabilityStatus = 'active' | 'inactive' | 'unknown';

export type Availability = {
  status: AvailabilityStatus;
  checkedAt: string;
  detail: string;
  durationMs?: number;
  lastSuccessAt?: string;
  consecutiveFailures?: number;
  lastError?: string;
  failureKind?: 'unreachable';
};
