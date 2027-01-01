export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

import { adminResource } from '../../../../src/backend/services/privateResponse';
import { GET as media } from '../../../../src/backend/controllers/vod/media';

export const GET = adminResource(media);
