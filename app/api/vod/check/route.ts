import { NextResponse } from 'next/server';
import { getVodCatalog, vodAuthorized } from '../../../../lib/vodCatalog';
import { checkVodStream } from '../../../../lib/checkVod';
import { handleAvailability } from '../../../../lib/serverAvailability';
import { hasVodSession } from '../../../../lib/vodProxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function POST(request: Request) {
  if (!vodAuthorized()) return NextResponse.json({ error: 'Fuente VOD no habilitada.' }, { status: 403 });
  if (!hasVodSession(request)) return NextResponse.json({ error: 'Inicia sesión para acceder a VOD.' }, { status: 401 });
  return handleAvailability(request, {
    prefix: 'm3ua:vod-availability:',
    notFound: 'Contenido no encontrado.',
    findUrl: async id => (await getVodCatalog()).items.find(item => item.id === id)?.url,
    check: checkVodStream,
  });
}
