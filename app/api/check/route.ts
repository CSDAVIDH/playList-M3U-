import { getCatalog } from '../../../lib/catalog';
import { checkStream } from '../../../lib/checkStream';
import { handleAvailability } from '../../../lib/serverAvailability';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function POST(request: Request) {
  return handleAvailability(request, {
    prefix: 'm3ua:availability:',
    notFound: 'Canal no encontrado en las fuentes configuradas.',
    allowSources: true,
    findUrl: async (id, sources) => (await getCatalog(false, sources)).channels.flatMap(item => item.alternatives).find(item => item.id === id)?.url,
    check: checkStream,
  });
}
