export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { adminResource } from '../../../../src/backend/services/privateResponse';
import { GET as poster } from '../../../../src/backend/controllers/vod/poster';

export const GET = adminResource(poster);
