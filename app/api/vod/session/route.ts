export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { adminResource } from '../../../../src/backend/services/privateResponse';
import { GET as session, POST as login, DELETE as logout } from '../../../../src/backend/controllers/vod/session';

export const GET = adminResource(session);
export const POST = adminResource(login);
export const DELETE = adminResource(logout);
