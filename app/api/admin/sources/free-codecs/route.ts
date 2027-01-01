export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

import { POST as inspect } from '../../../../../src/backend/controllers/admin/sources/free-codecs';
import { privateNoStore } from '../../../../../src/backend/services/privateResponse';

export const POST = privateNoStore(inspect);
