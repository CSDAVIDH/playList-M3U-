export type StagingType = 'tv' | 'radio' | 'undetermined';
export type StagingStatus = 'active' | 'inactive' | 'pending';

export type StagingEntry = {
  sourceId: string;
  ordinal: number;
  snapshot: string | null;
  name: string;
  country: string | null;
  category: string | null;
  identifier: string | null;
  language: string | null;
  type: StagingType;
  confidence: 'high' | 'medium' | 'low';
  status: StagingStatus;
  lastCheck: {
    checkedAt: string;
    outcome: string;
    httpStatus: number | null;
    formatIdentified: boolean;
    manifestValid: boolean;
    segmentAccessible: boolean;
  } | null;
};

export type StagingPage = {
  entries: StagingEntry[];
  total: number;
  offset: number;
  sources: { id: string; name: string }[];
};
