export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

import { adminResource } from '../../../../src/backend/services/privateResponse';
import { GET as catalog } from '../../../../src/backend/controllers/vod/catalog';

export const GET = adminResource(catalog);
