export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

import { adminResource } from '../../../src/backend/services/privateResponse';
import { GET as inspectMedia } from '../../../src/backend/controllers/media-info';

export const GET = adminResource(inspectMedia);
