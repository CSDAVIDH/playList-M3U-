import 'server-only';

import { getCatalog } from '../services/catalog';
import { checkRecoveredStream } from '../services/checkRecoveredStream';
import { handleAvailability } from '../services/serverAvailability';
import { requireAdmin } from '../auth/requireAdmin';
import { sameAdminOrigin } from '../auth/adminAuth';
import { NextResponse } from 'next/server';

export async function POST(request: Request) {
  const denied = await requireAdmin(request);
  if (denied) return denied;
  if (!sameAdminOrigin(request)) return NextResponse.json({ error: 'Origen no permitido.' },
    { status: 403, headers: { 'Cache-Control': 'no-store' } });
  const response = await handleAvailability(request, {
    prefix: 'm3ua:availability:',
    notFound: 'Canal no encontrado en las fuentes configuradas.',
    allowSources: true,
    findUrl: async (id, sources) => (await getCatalog(false, sources)).channels.flatMap(item => item.alternatives).find(item => item.id === id)?.url,
    check: checkRecoveredStream,
  });
  response.headers.set('Cache-Control', 'no-store');
  return response;
}
