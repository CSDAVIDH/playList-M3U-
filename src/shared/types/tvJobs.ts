import type { Availability } from '../availability';

export type JobStatus = 'pending' | 'processing' | 'completed' | 'failed';
export type TvJob = {
  id: string; status: JobStatus; total: number; processed: number;
  active: number; inactive: number; unknown: number; errors: number;
  generation: number;
  createdAt: string; updatedAt: string; finishedAt: string;
};
export type JobResult = { id: string; result: Availability };
