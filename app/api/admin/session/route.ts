export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import * as session from '../../../../src/backend/controllers/admin/session';
import { privateNoStore } from '../../../../src/backend/services/privateResponse';

export const GET = privateNoStore(session.GET);
export const POST = privateNoStore(session.POST);
export const DELETE = privateNoStore(session.DELETE);
