export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { adminResource } from '../../../../src/backend/services/privateResponse';
import { GET as metadata } from '../../../../src/backend/controllers/vod/metadata';

export const GET = adminResource(metadata);
