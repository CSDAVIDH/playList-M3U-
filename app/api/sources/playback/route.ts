export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { adminResource } from '../../../../src/backend/services/privateResponse';
import { POST as preparePlayback } from '../../../../src/backend/controllers/sources/playback';

export const POST = adminResource(preparePlayback);
