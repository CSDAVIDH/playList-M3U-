export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { GET as getSummary } from '../../../../src/backend/controllers/admin/audit-summary';
import { privateNoStore } from '../../../../src/backend/services/privateResponse';

export const GET = privateNoStore(getSummary);
