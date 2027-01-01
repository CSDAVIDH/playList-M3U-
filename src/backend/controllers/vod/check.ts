import 'server-only';

import { getVodCatalog } from '../../services/vodCatalog';
import { checkVodStream } from '../../services/checkVod';
import { handleAvailability } from '../../services/serverAvailability';
import { isInformationalVod } from '../../../shared/vodModel';
import { requireAdmin } from '../../auth/requireAdmin';
import { sameAdminOrigin } from '../../auth/adminAuth';
import { NextResponse } from 'next/server';

export async function POST(request: Request) {
  const denied = await requireAdmin(request);
  if (denied) return denied;
  if (!sameAdminOrigin(request)) return NextResponse.json({ error: 'Origen no permitido.' },
    { status: 403, headers: { 'Cache-Control': 'no-store' } });
  const response = await handleAvailability(request, {
    prefix: 'm3ua:vod-availability:',
    notFound: 'Contenido no encontrado.',
    findUrl: async id => {
      const item = (await getVodCatalog()).items.find(entry => entry.id === id);
      return item && !isInformationalVod(item) ? item.url : undefined;
    },
    check: checkVodStream,
  });
  response.headers.set('Cache-Control', 'no-store');
  return response;
}
