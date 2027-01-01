export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

import { POST as check } from '../../../../src/backend/controllers/vod/check';
import { privateNoStore } from '../../../../src/backend/services/privateResponse';

export const POST = privateNoStore(check);
