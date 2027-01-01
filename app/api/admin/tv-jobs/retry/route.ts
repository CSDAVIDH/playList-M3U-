export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { POST as retry } from '../../../../../src/backend/controllers/admin/tv-jobs/retry';
import { privateNoStore } from '../../../../../src/backend/services/privateResponse';

export const POST = privateNoStore(retry);
