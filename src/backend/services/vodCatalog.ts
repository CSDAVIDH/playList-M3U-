import 'server-only';

import { createHash } from 'node:crypto';
import { parseM3U } from '../../modules/catalog/parseM3U';
import { fetchPlaylist, fetchRaiserPlaylist } from '../integrations/playlist';
import { classifyVod, PrivateVodEntry, VodEntry } from '../../shared/vodModel';

const sourceUrl = 'https://gist.githubusercontent.com/tricolorpaulista/aab8e2f3e7d146752ac81870f26f4722/raw/442c2f4086d8c6f5861080ea93a24544b05ffef0/Cinema.m3u';
const sourceSha256 = 'cab048e058b954c4e88bf190af05460c8a9bcfe458e3b94e0bbb2d3709a01f7a';
const raiserUrl = 'https://gist.githubusercontent.com/RaiserYT/44ad6818049969bd0dcc6507aad9782d/raw/51b6676563e7c079e622e8f7ab772cfc7a43ac1e/LISTA%20EXCLUSIVA.m3u';
const raiserSha256 = 'b5b2049e9e5bfb03b2fca60deafd91ea7325e9c6ddc0a8c8a20be15f3a53c20d';
export const vodSourcePage = 'https://gist.github.com/tricolorpaulista/aab8e2f3e7d146752ac81870f26f4722';
type VodCatalog = { items: PrivateVodEntry[]; version: string; updatedAt: string; warning?: string };

export function vodAuthorized(): boolean {
  return true;
}

export function parseVodPlaylist(content: string, source: 'Cinema.m3u' | 'RaiserYT' = 'Cinema.m3u'): PrivateVodEntry[] {
  const seen = new Map<string, PrivateVodEntry>();
  const items: PrivateVodEntry[] = [];
  for (const channel of parseM3U(content, undefined, true)) {
    const id = createHash('sha256').update(source === 'Cinema.m3u' ? 'cinema\0' : 'raiseryt\0').update(channel.url).digest('hex');
    const item = classifyVod(channel, id, source);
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

export function mergeVodSources(lists: PrivateVodEntry[][]): PrivateVodEntry[] {
  const entries = new Map<string, PrivateVodEntry>();
  for (const item of lists.flat()) {
    const existing = entries.get(item.url);
    if (!existing) {
      entries.set(item.url, { ...item, sources: [...(item.sources || [item.source])], m3uMetadata: item.m3uMetadata ? [...item.m3uMetadata] : undefined });
      continue;
    }
    existing.sources = Array.from(new Set([...(existing.sources || [existing.source]), ...(item.sources || [item.source])]));
    existing.poster ||= item.poster;
    existing.hasPoster = !!existing.poster;
    existing.description ||= item.description;
    existing.year ??= item.year;
    if (item.m3uMetadata) existing.m3uMetadata = [...(existing.m3uMetadata || []), ...item.m3uMetadata];
    const categories = [...existing.categories, ...item.categories].filter(value => value !== 'Sin clasificar');
    existing.categories = categories.length ? Array.from(new Set(categories)) : ['Sin clasificar'];
    existing.category = existing.categories[0];
  }
  return [...entries.values()];
}

export function createVodCatalogLoader(loadItems: () => Promise<PrivateVodEntry[]>, allowEmpty = false) {
  let cache: (VodCatalog & { expires: number }) | undefined;
  let loading: Promise<VodCatalog> | undefined;
  return async (refresh = false): Promise<VodCatalog> => {
    if (!refresh && cache && cache.expires > Date.now()) return cache;
    if (loading) return loading;
    loading = (async () => {
      try {
        const items = await loadItems();
        if (!items.length && !allowEmpty) throw new Error('La lista no contiene entradas VOD válidas.');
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

const loadCinema = createVodCatalogLoader(async () => parseVodPlaylist(await fetchPlaylist(sourceUrl, sourceSha256)));
const loadRaiser = createVodCatalogLoader(async () => parseVodPlaylist(await fetchRaiserPlaylist(raiserUrl, raiserSha256), 'RaiserYT'));

export function createCombinedVodLoader(sources: { name: string; load: (refresh: boolean) => Promise<VodCatalog> }[]) {
  return async (refresh = false): Promise<VodCatalog> => {
    const results = await Promise.allSettled(sources.map(source => source.load(refresh)));
    const catalogs = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
    if (!catalogs.length) throw new Error('No se pudo cargar ninguna fuente VOD.');
    const items = mergeVodSources(catalogs.map(catalog => catalog.items));
    const warnings = results.flatMap((result, index) => result.status === 'rejected'
      ? [`No se pudo cargar ${sources[index].name}.`]
      : result.value.warning ? [`${sources[index].name}: ${result.value.warning}`] : []);
    return {
      items,
      version: createHash('sha256').update(JSON.stringify(items)).digest('hex'),
      updatedAt: catalogs.map(catalog => catalog.updatedAt).sort().at(-1)!,
      warning: warnings.length ? warnings.join(' ') : undefined,
    };
  };
}

const catalogSources = [
  { name: 'Cinema.m3u', load: loadCinema },
  { name: 'RaiserYT', load: loadRaiser },
];
const getCatalog = createCombinedVodLoader(catalogSources);

export function getVodCatalog(refresh = false) {
  return getCatalog(refresh);
}

export function publicVodItem(item: PrivateVodEntry): VodEntry {
  const { url, poster, m3uMetadata, ...entry } = item;
  return entry;
}
