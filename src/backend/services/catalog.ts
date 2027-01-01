import 'server-only';

import { createHash } from 'node:crypto';
import { Channel, parseM3U } from '../../modules/catalog/parseM3U';
import { fetchRegisteredTvPlaylist } from '../integrations/playlist';
import { acquireLocal } from './localLimits';
import { tvSources, TvSourceId } from '../../modules/tv/tvSources';
import type { CatalogChannel, SourceImportState } from '../../shared/types/tvCatalog';
import { readRecoveredEntries, recoveredId, recoveredPublicStations } from './recoveredCatalog';
type Source = { id: TvSourceId; name: string; enabledByDefault: boolean } & ({ url: string; country?: string; language?: string } | { channels: Channel[] });

const sources: Source[] = tvSources.map(source => source.id === 'manual'
  ? { id: source.id, name: source.name, enabledByDefault: source.enabledByDefault, channels: [{ name: 'RTP Bolivia', url: 'https://rtp.noxun.net/hls720/stream3.m3u8', countries: ['BO'] }] }
  : { id: source.id, name: source.name, enabledByDefault: source.enabledByDefault, url: source.url, country: source.country ?? undefined, language: source.language ?? undefined });

const cachedSources = new Map<string, Channel[]>();
const sourceExpires = new Map<string, number>();
const sourceLoading = new Map<string, Promise<Channel[]>>();
const sourceStates = new Map<TvSourceId, SourceImportState>();
type Catalog = { channels: CatalogChannel[]; warnings: string[]; version: string; sourceStates: Partial<Record<TvSourceId, SourceImportState>> };
const catalogCache = new Map<string, Catalog & { expires: number }>();
const loading = new Map<string, { promise: Promise<Catalog>; refresh: boolean }>();

export function mergeChannels(lists: Channel[][]): CatalogChannel[] {
  const channels: CatalogChannel[] = [];
  const byUrl = new Map<string, CatalogChannel>();
  const byTvgId = new Map<string, CatalogChannel>();
  for (const channel of lists.flat()) {
    const tvgId = channel.tvgId?.trim().toLowerCase();
    const existing = byUrl.get(channel.url) || (tvgId ? byTvgId.get(tvgId) : undefined);
    if (existing) {
      existing.countries = Array.from(new Set([...existing.countries, ...(channel.countries || [])]));
      if (channel.countryTags?.length) existing.countryTags = Array.from(new Set([...(existing.countryTags || []), ...channel.countryTags]));
      existing.categories = Array.from(new Set([...existing.categories, ...(channel.categories || [])]));
      existing.sourceIds = Array.from(new Set([...existing.sourceIds, ...(channel.sourceIds || [])]));
      const alternative = existing.alternatives.find(item => item.url === channel.url);
      if (alternative) alternative.sourceIds = Array.from(new Set([...alternative.sourceIds, ...(channel.sourceIds || [])]));
      else existing.alternatives.push({ id: createHash('sha256').update(channel.url).digest('hex'), url: channel.url, sourceIds: channel.sourceIds || [] });
      if (!existing.tvgLogo && channel.tvgLogo) existing.tvgLogo = channel.tvgLogo;
      if (!existing.tvgId && channel.tvgId) existing.tvgId = channel.tvgId;
      if (!existing.language && channel.language) existing.language = channel.language;
      byUrl.set(channel.url, existing);
      if (tvgId && !byTvgId.has(tvgId)) byTvgId.set(tvgId, existing);
      continue;
    }
    const id = createHash('sha256').update(channel.url).digest('hex');
    const entry: CatalogChannel = {
      ...channel,
      id,
      countries: channel.countries || [],
      categories: channel.categories || [],
      sourceIds: channel.sourceIds || [],
      alternatives: [{ id, url: channel.url, sourceIds: channel.sourceIds || [] }],
    };
    channels.push(entry);
    byUrl.set(channel.url, entry);
    if (tvgId) byTvgId.set(tvgId, entry);
  }
  return channels;
}

async function loadSource(source: Source, refresh: boolean, fetchSource: (id: TvSourceId) => Promise<string>): Promise<Channel[]> {
  if ('channels' in source) {
    const now = new Date().toISOString();
    sourceStates.set(source.id, { status: 'ok', checkedAt: now, updatedAt: now, count: source.channels.length });
    return source.channels.map(channel => ({ ...channel, sourceIds: [source.id] }));
  }
  const cached = cachedSources.get(source.url);
  if (!refresh && cached && (sourceExpires.get(source.url) || 0) > Date.now()) return cached;
  const pending = sourceLoading.get(source.url);
  if (pending) return pending;
  const promise = (async () => {
    let release: (() => void) | null = null;
    const deadline = Date.now() + 10_000;
    try {
      while (!(release = acquireLocal('tv-import', 6)) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
      if (!release) throw new Error('Límite de importaciones simultáneas alcanzado.');
      const text = await fetchSource(source.id);
      const channels = parseM3U(text, source.country).map(channel => ({ ...channel, language: channel.language || source.language, sourceIds: [source.id] }));
      cachedSources.set(source.url, channels);
      sourceExpires.set(source.url, Date.now() + 5 * 60_000);
      const now = new Date().toISOString();
      sourceStates.set(source.id, { status: 'ok', checkedAt: now, updatedAt: now, count: channels.length });
      return channels;
    } catch (error) {
      const previous = sourceStates.get(source.id);
      sourceStates.set(source.id, { status: 'error', checkedAt: new Date().toISOString(), updatedAt: previous?.updatedAt, count: previous?.count || 0, error: error instanceof Error ? error.message : 'Error no identificado.' });
      throw error;
    } finally {
      release?.();
      for (const key of catalogCache.keys()) if (key.split(',').includes(source.id)) catalogCache.delete(key);
    }
  })();
  sourceLoading.set(source.url, promise);
  try { return await promise; }
  finally { sourceLoading.delete(source.url); }
}

async function getRemoteCatalog(refresh = false, enabledIds?: TvSourceId[], fetchSource = fetchRegisteredTvPlaylist): Promise<Catalog> {
  const enabled = enabledIds === undefined ? sources.filter(source => source.enabledByDefault) : sources.filter(source => enabledIds.includes(source.id));
  const key = enabled.map(source => source.id).join(',');
  const cached = catalogCache.get(key);
  if (!refresh && cached && cached.expires > Date.now()) return cached;
  const pending = loading.get(key);
  if (pending) {
    if (refresh && !pending.refresh) {
      await pending.promise;
      return getRemoteCatalog(true, enabledIds, fetchSource);
    }

    return pending.promise;
  }
  const promise = (async () => {
    const results = await Promise.allSettled(enabled.map(source => loadSource(source, refresh, fetchSource)));
    const warnings: string[] = [];
    const lists = results.map((result, index) => {
      const source = enabled[index];
      if (result.status === 'fulfilled') {
        return result.value;
      }
      const previous = 'url' in source ? cachedSources.get(source.url) : undefined;
      warnings.push(`${source.name}: no se pudo actualizar${previous ? '; se conserva la copia anterior' : ''}.`);
      console.error(`Error al cargar ${source.name}.`);
      return previous || [];
    });
    const manualIndex = enabled.findIndex(source => source.id === 'manual');
    const merged = mergeChannels(manualIndex < 0 ? lists : [lists[manualIndex], ...lists.filter((_, index) => index !== manualIndex)]);
    const channels = manualIndex < 0 ? merged : [
      ...merged.filter(channel => !channel.sourceIds.includes('manual')),
      ...merged.filter(channel => channel.sourceIds.includes('manual')),
    ];
    const version = createHash('sha256').update(JSON.stringify(channels)).digest('hex');
    const result = { channels, warnings, version, sourceStates: Object.fromEntries(enabled.flatMap(source => {
      const state = sourceStates.get(source.id);
      return state ? [[source.id, state]] : [];
    })) };
    for (const [cacheKey, entry] of catalogCache) if (entry.expires <= Date.now()) catalogCache.delete(cacheKey);
    if (catalogCache.size >= 6) {
      const oldest = catalogCache.keys().next().value;
      if (oldest !== undefined) catalogCache.delete(oldest);
    }
    catalogCache.set(key, { ...result, expires: Date.now() + 5 * 60_000 });
    return result;
  })();
  loading.set(key, { promise, refresh });
  try {
    return await promise;
  } finally {
    loading.delete(key);
  }
}

export async function getCatalog(refresh = false, enabledIds?: TvSourceId[], fetchSource?: (id: TvSourceId) => Promise<string>): Promise<Catalog> {
  if (fetchSource) return getRemoteCatalog(refresh, enabledIds, fetchSource);
  const selected = enabledIds === undefined || enabledIds.length === tvSources.length ? undefined :
    [...enabledIds, ...(enabledIds.includes('original') ? ['backup-original', 'backup-added'] : [])];
  const stations = recoveredPublicStations(readRecoveredEntries(), selected);
  const channels: CatalogChannel[] = stations.map(station => {
    const id = recoveredId(station.type, station.streamUrl);
    return [{
      id, name: station.name, url: station.streamUrl, tvgLogo: station.logo || undefined,
      language: station.language || undefined, groupTitle: station.category || undefined,
      countries: station.country ? [station.country] : [], categories: station.category ? [station.category] : [],
      sourceIds: [], alternatives: [{ id, url: station.streamUrl, sourceIds: [] }],
    }];
  }).flat();
  return { channels, warnings: [], version: createHash('sha256').update(JSON.stringify(stations)).digest('hex'), sourceStates: {} };
}
