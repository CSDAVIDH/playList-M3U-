import { proxyStream } from '../../../src/backend/services/streamProxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export const GET = proxyStream;
export const HEAD = proxyStream;
