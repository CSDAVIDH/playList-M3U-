export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

import { adminResource } from '../../../../src/backend/services/privateResponse';
import { POST as importSource } from '../../../../src/backend/controllers/sources/import';

export const POST = adminResource(importSource);
