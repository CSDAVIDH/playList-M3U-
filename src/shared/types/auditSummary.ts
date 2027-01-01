export type AuditSummary = {
  version: 1;
  generatedAt: string;
  totalEntries: number;
  priorPending: number;
  mediaType: { tv: number; radio: number; undetermined: number };
  confidence: { high: number; medium: number; low: number };
  catalogUrlEntries: number;
  catalogIdentifierEntries: number;
  identifierConflicts: number;
  pendingActivity: number;
};
