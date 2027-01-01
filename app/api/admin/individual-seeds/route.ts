import { GET as getSeeds } from '../../../../src/backend/controllers/admin/individual-seeds';
import { privateNoStore } from '../../../../src/backend/services/privateResponse';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = privateNoStore(getSeeds);
