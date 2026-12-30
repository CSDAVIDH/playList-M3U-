import { createHash } from 'node:crypto';
import { parseM3U } from './parseM3U';
import { fetchPlaylist } from './playlist';
import { classifyVod, PrivateVodEntry, VodEntry } from './vodModel';

const sourceUrl = 'https://gist.githubusercontent.com/tricolorpaulista/aab8e2f3e7d146752ac81870f26f4722/raw/442c2f4086d8c6f5861080ea93a24544b05ffef0/Cinema.m3u';
const sourceSha256 = 'cab048e058b954c4e88bf190af05460c8a9bcfe458e3b94e0bbb2d3709a01f7a';
export const vodSourcePage = 'https://gist.github.com/tricolorpaulista/aab8e2f3e7d146752ac81870f26f4722';
type VodCatalog = { items: PrivateVodEntry[]; version: string; updatedAt: string; warning?: string };

export function vodAuthorized(): boolean {
  return process.env.VOD_CINEMA_AUTHORIZED === 'true';
}

export function parseVodPlaylist(content: string): PrivateVodEntry[] {
  const seen = new Map<string, PrivateVodEntry>();
  const items: PrivateVodEntry[] = [];
  for (const channel of parseM3U(content, undefined, true)) {
    const id = createHash('sha256').update('cinema\0').update(channel.url).digest('hex');
    const item = classifyVod(channel, id);
    if (!item) continue;
    const previous = seen.get(channel.url);
    if (previous) {
      if (item.m3uMetadata) previous.m3uMetadata?.push(...item.m3uMetadata);
      continue;
    }
    seen.set(channel.url, item);
    items.push(item);
  }
  return items;
}

export function createVodCatalogLoader(loadItems: () => Promise<PrivateVodEntry[]>) {
  let cache: (VodCatalog & { expires: number }) | undefined;
  let loading: Promise<VodCatalog> | undefined;
  return async (refresh = false): Promise<VodCatalog> => {
    if (!refresh && cache && cache.expires > Date.now()) return cache;
    if (loading) return loading;
    loading = (async () => {
      try {
        const items = await loadItems();
        if (!items.length) throw new Error('La lista no contiene entradas VOD válidas.');
        const version = createHash('sha256').update(JSON.stringify(items)).digest('hex');
        cache = { items, version, updatedAt: new Date().toISOString(), expires: Date.now() + 300_000 };
        return cache;
      } catch (error) {
        console.error('No se pudo actualizar la fuente VOD.');
        if (!cache) throw error;
        cache = { ...cache, expires: Date.now() + 30_000, warning: 'No se pudo actualizar la fuente VOD; se conserva el último catálogo disponible.' };
        return cache;
      }
    })();
    try {
      return await loading;
    } finally {
      loading = undefined;
    }
  };
}

const loadVodCatalog = createVodCatalogLoader(async () => parseVodPlaylist(await fetchPlaylist(sourceUrl, sourceSha256)));

export async function getVodCatalog(refresh = false): Promise<VodCatalog> {
  if (!vodAuthorized()) throw new Error('Fuente VOD no habilitada por el administrador.');
  return loadVodCatalog(refresh);
}

export function publicVodItem(item: PrivateVodEntry): VodEntry {
  const { url, poster, m3uMetadata, ...entry } = item;
  return entry;
}
