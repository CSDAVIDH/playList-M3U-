import 'server-only';

import { getVodCatalog } from '../../services/vodCatalog';
import { checkVodStream } from '../../services/checkVod';
import { handleAvailability } from '../../services/serverAvailability';
import { isInformationalVod } from '../../../shared/vodModel';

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
