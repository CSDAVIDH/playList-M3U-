import 'server-only';

import { getCatalog } from '../services/catalog';
import { checkStream } from '../services/checkStream';
import { handleAvailability } from '../services/serverAvailability';

export async function POST(request: Request) {
  return handleAvailability(request, {
    prefix: 'm3ua:availability:',
    notFound: 'Canal no encontrado en las fuentes configuradas.',
    allowSources: true,
    findUrl: async (id, sources) => (await getCatalog(false, sources)).channels.flatMap(item => item.alternatives).find(item => item.id === id)?.url,
    check: checkStream,
  });
}
