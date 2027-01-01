export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

import * as jobs from '../../../../src/backend/controllers/admin/tv-jobs';
import { privateNoStore } from '../../../../src/backend/services/privateResponse';

export const GET = privateNoStore(jobs.GET);
export const POST = privateNoStore(jobs.POST);
