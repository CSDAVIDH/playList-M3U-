import { createHash } from 'node:crypto';
import { Channel, parseM3U } from './parseM3U';
import { fetchPlaylist } from './playlist';
import { tvSources, TvSourceId } from './tvSources';

export type CatalogChannel = Channel & { id: string; countries: string[]; categories: string[]; sourceIds: string[] };
type Source = { id: TvSourceId; name: string } & ({ url: string; country?: string } | { channels: Channel[] });

const sources: Source[] = [
  { ...tvSources[0], url: 'https://raw.githubusercontent.com/helenfernanda/gratis/main/iptvlegal.m3u' },
  { ...tvSources[1], url: 'https://iptv-org.github.io/iptv/index.m3u' },
  { ...tvSources[2], url: 'https://iptv-org.github.io/iptv/countries/es.m3u', country: 'ES' },
  { ...tvSources[3], url: 'https://raw.githubusercontent.com/Free-TV/IPTV/master/playlists/playlist_brazil.m3u8', country: 'BR' },
  { ...tvSources[4], channels: [{ name: 'RTP Bolivia', url: 'https://rtp.noxun.net/hls720/stream3.m3u8', countries: ['BO'] }] },
];

const cachedSources = new Map<string, Channel[]>();
const sourceExpires = new Map<string, number>();
const sourceLoading = new Map<string, Promise<Channel[]>>();
type Catalog = { channels: CatalogChannel[]; warnings: string[]; version: string };
const catalogCache = new Map<string, Catalog & { expires: number }>();
const loading = new Map<string, Promise<Catalog>>();

const normalizeName = (name: string) => name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es').replace(/\s+/g, ' ').trim();

export function mergeChannels(lists: Channel[][]): CatalogChannel[] {
  const channels: CatalogChannel[] = [];
  const byUrl = new Map<string, CatalogChannel>();
  const byName = new Map<string, CatalogChannel>();
  const parents = new Map<CatalogChannel, CatalogChannel>();
  const order = new Map<CatalogChannel, number>();
  const root = (channel: CatalogChannel): CatalogChannel => {
    let result = channel;
    while (parents.has(result)) result = parents.get(result)!;
    return result;
  };
  for (const channel of lists.flat()) {
    const name = normalizeName(channel.name);
    const urlMatch = byUrl.get(channel.url);
    const nameMatch = name !== 'sin nombre' ? byName.get(name) : undefined;
    let existing = urlMatch ? root(urlMatch) : nameMatch ? root(nameMatch) : undefined;
    if (urlMatch && nameMatch && root(urlMatch) !== root(nameMatch)) {
      const first = root(urlMatch);
      const second = root(nameMatch);
      const keep = order.get(first)! < order.get(second)! ? first : second;
      const remove = keep === first ? second : first;
      parents.set(remove, keep);
      keep.countries = Array.from(new Set([...keep.countries, ...remove.countries]));
      keep.categories = Array.from(new Set([...keep.categories, ...remove.categories]));
      keep.sourceIds = Array.from(new Set([...keep.sourceIds, ...remove.sourceIds]));
      existing = keep;
    }
    if (existing) {
      existing.countries = Array.from(new Set([...existing.countries, ...(channel.countries || [])]));
      existing.categories = Array.from(new Set([...existing.categories, ...(channel.categories || [])]));
      existing.sourceIds = Array.from(new Set([...existing.sourceIds, ...(channel.sourceIds || [])]));
      byUrl.set(channel.url, existing);
      if (name !== 'sin nombre') byName.set(name, existing);
      continue;
    }
    const entry: CatalogChannel = {
      ...channel,
      id: createHash('sha256').update(channel.url).digest('hex'),
      countries: channel.countries || [],
      categories: channel.categories || [],
      sourceIds: channel.sourceIds || [],
    };
    channels.push(entry);
    order.set(entry, channels.length);
    byUrl.set(channel.url, entry);
    if (name !== 'sin nombre') byName.set(name, entry);
  }
  return channels.filter(channel => !parents.has(channel));
}

async function loadSource(source: Source, refresh: boolean): Promise<Channel[]> {
  if ('channels' in source) return source.channels.map(channel => ({ ...channel, sourceIds: [source.id] }));
  const cached = cachedSources.get(source.url);
  if (!refresh && cached && (sourceExpires.get(source.url) || 0) > Date.now()) return cached;
  const pending = sourceLoading.get(source.url);
  if (pending) return pending;
  const promise = (async () => {
    const channels = parseM3U(await fetchPlaylist(source.url), source.country).map(channel => ({ ...channel, sourceIds: [source.id] }));
    cachedSources.set(source.url, channels);
    sourceExpires.set(source.url, Date.now() + 5 * 60_000);
    for (const key of catalogCache.keys()) if (key.split(',').includes(source.id)) catalogCache.delete(key);
    return channels;
  })();
  sourceLoading.set(source.url, promise);
  try { return await promise; }
  finally { sourceLoading.delete(source.url); }
}

export async function getCatalog(refresh = false, enabledIds?: TvSourceId[]): Promise<Catalog> {
  const enabled = enabledIds === undefined ? sources : sources.filter(source => enabledIds.includes(source.id));
  const key = enabled.map(source => source.id).join(',');
  const cached = catalogCache.get(key);
  if (!refresh && cached && cached.expires > Date.now()) return cached;
  const pending = loading.get(key);
  if (pending) return pending;
  const promise = (async () => {
    const results = await Promise.allSettled(enabled.map(source => loadSource(source, refresh)));
    const warnings: string[] = [];
    const lists = results.map((result, index) => {
      const source = enabled[index];
      if (result.status === 'fulfilled') {
        return result.value;
      }
      const previous = 'url' in source ? cachedSources.get(source.url) : undefined;
      warnings.push(`${source.name}: no se pudo actualizar${previous ? '; se conserva la copia anterior' : ''}.`);
      console.error(`Error al cargar ${source.name}:`, result.reason);
      return previous || [];
    });
    if (enabled.length && results.every(result => result.status === 'rejected') && lists.every(list => list.length === 0)) {
      throw new Error('No se pudo cargar ninguna lista.');
    }
    const manualIndex = enabled.findIndex(source => source.id === 'manual');
    const merged = mergeChannels(manualIndex < 0 ? lists : [lists[manualIndex], ...lists.filter((_, index) => index !== manualIndex)]);
    const channels = manualIndex < 0 ? merged : [
      ...merged.filter(channel => !channel.sourceIds.includes('manual')),
      ...merged.filter(channel => channel.sourceIds.includes('manual')),
    ];
    const version = createHash('sha256').update(JSON.stringify(channels.map(channel => [channel.id, channel.sourceIds, channel.countries, channel.categories]))).digest('hex');
    const result = { channels, warnings, version };
    for (const [cacheKey, entry] of catalogCache) if (entry.expires <= Date.now()) catalogCache.delete(cacheKey);
    if (catalogCache.size >= 6) {
      const oldest = catalogCache.keys().next().value;
      if (oldest !== undefined) catalogCache.delete(oldest);
    }
    catalogCache.set(key, { ...result, expires: Date.now() + 5 * 60_000 });
    return result;
  })();
  loading.set(key, promise);
  try {
    return await promise;
  } finally {
    loading.delete(key);
  }
}
