import { getVodCatalog } from '../../../../lib/vodCatalog';
import { checkVodStream } from '../../../../lib/checkVod';
import { handleAvailability } from '../../../../lib/serverAvailability';
import { isInformationalVod } from '../../../../lib/vodModel';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function POST(request: Request) {
  return handleAvailability(request, {
    prefix: 'm3ua:vod-availability:',
    notFound: 'Contenido no encontrado.',
    findUrl: async id => {
      const item = (await getVodCatalog()).items.find(entry => entry.id === id);
      return item && !isInformationalVod(item) ? item.url : undefined;
    },
    check: checkVodStream,
  });
}
