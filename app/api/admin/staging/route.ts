export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { GET as getStaging, POST as checkStaging } from '../../../../src/backend/controllers/admin/staging';
import { privateNoStore } from '../../../../src/backend/services/privateResponse';

export const GET = privateNoStore(getStaging);
export const POST = privateNoStore(checkStaging);
