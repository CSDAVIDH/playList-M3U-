import { createChannelForReview, parseJsonChannel } from './jsonChannel';
import type { JsonChannel } from './jsonChannel';
import { mergeTvResult } from '../tv/tvAvailability';
import type { Availability } from '../../shared/availability';
import type { CatalogChannel } from '../../shared/types/tvCatalog';
import type { TvAvailability } from '../tv/tvAvailability';
import { parseM3U } from './parseM3U';
import { countryGroup, VARIED } from '../tv/tvCountries';

export type JsonCatalog = { version: 2; channels: JsonChannel[]; review: JsonChannel[]; rejected: JsonChannel[] };
export type ChannelConflict = { name: string; source: string; reasons: string[] };
export const jsonCatalogKey = 'm3ua:json-catalog:v1';
export const maxJsonCatalogEntries = 1000;

export function emptyJsonCatalog(): JsonCatalog {
  return { version: 2, channels: [], review: [], rejected: [] };
}

export function localTvChannels(catalog: JsonCatalog): { channels: CatalogChannel[]; availability: TvAvailability } {
  const channels: CatalogChannel[] = [];
  const availability: TvAvailability = {};
  for (const channel of catalog.channels) {
    if (!channel.enabled) continue;
    const id = `local:${channel.id}`;
    const alternatives = (channel.streamAlternatives || [{ url: channel.streamUrl, sourceIds: [channel.source.id] }])
      .map((alternative, index) => ({ ...alternative, id: index === 0 ? id : `${id}:${index}` }));
    channels.push({
      id, name: channel.name, url: channel.streamUrl, tvgLogo: channel.logo || undefined,
      tvgId: channel.epgId || undefined, language: channel.language || undefined,
      groupTitle: channel.category || undefined, categories: channel.category ? [channel.category] : [],
      countries: channel.country ? [channel.country] : [], sourceIds: channel.provenance?.map(item => item.sourceId) || [channel.source.id],
      alternatives,
      localChannel: channel,
    });
    availability[id] = {
      status: channel.status,
      detail: channel.lastChecked ? 'Resultado guardado en el catálogo local.' : channel.lastPlayedAt ? 'Reproducción confirmada en este navegador.' : 'Pendiente de comprobación.',
      checkedAt: channel.lastChecked || undefined,
      lastSuccessAt: channel.lastSuccessfulCheck || undefined,
      lastPlayedAt: channel.lastPlayedAt || undefined,
      consecutiveFailures: channel.consecutiveFailures,
    };
    alternatives.slice(1).forEach(alternative => {
      availability[alternative.id] = { status: 'pending', detail: 'Alternativa pendiente de comprobación.' };
    });
  }
  return { channels, availability };
}

export function readJsonCatalog(raw: string | null): JsonCatalog {
  if (raw === null) return emptyJsonCatalog();
  const data: unknown = JSON.parse(raw);
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      !('version' in data) || (data.version !== 1 && data.version !== 2) || !('channels' in data) || !Array.isArray(data.channels) ||
      !('review' in data) || !Array.isArray(data.review) ||
      (data.version === 2 && (!('rejected' in data) || !Array.isArray(data.rejected)))) {
    throw new Error('El catálogo JSON guardado no es válido.');
  }
  const rejected = 'rejected' in data && Array.isArray(data.rejected) ? data.rejected : [];
  if (data.channels.length + data.review.length + rejected.length > maxJsonCatalogEntries) throw new Error('El catálogo JSON guardado es demasiado grande.');
  const channels = data.channels.map(parseJsonChannel);
  if (new Set(channels.map(item => item.id)).size !== channels.length) throw new Error('El catálogo JSON contiene IDs duplicados.');
  return { version: 2, channels, review: data.review.map(createChannelForReview), rejected: rejected.map(createChannelForReview) };
}

export function stageJsonChannels(catalog: JsonCatalog, raw: string): JsonCatalog {
  if (raw.length > 1024 * 1024) throw new Error('El archivo JSON supera 1 MiB.');
  const data: unknown = JSON.parse(raw);
  if (!Array.isArray(data) || data.length === 0 || data.length + catalog.channels.length + catalog.review.length + catalog.rejected.length > maxJsonCatalogEntries) {
    throw new Error('El archivo debe ser un arreglo no vacío de hasta 1000 canales en total.');
  }
  const staged = data.map((item, index) => {
    try { return createChannelForReview(item); }
    catch (error) {
      throw new Error(`Canal ${index + 1}: ${error instanceof Error ? error.message : 'registro inválido.'}`);
    }
  });
  return { ...catalog, review: [...catalog.review, ...staged] };
}

export function stageM3uChannels(catalog: JsonCatalog, raw: string, sourceId: string): JsonCatalog {
  if (raw.length > 1024 * 1024) throw new Error('El archivo M3U supera 1 MiB.');
  if (!/^#EXTM3U(?:\s|$)/.test(raw.replace(/^\uFEFF/, '').trimStart())) throw new Error('El archivo no es una lista M3U válida.');
  if (!sourceId.trim() || sourceId.length > 200) throw new Error('Indica el identificador de la fuente autorizada.');
  const parsed = parseM3U(raw, undefined, true);
  const declared = raw.split(/\r?\n/).filter(line => line.trim().startsWith('#EXTINF')).length;
  if (!parsed.length || parsed.length !== declared) throw new Error('La lista contiene entradas incompletas o no admitidas.');
  if (catalog.channels.length + catalog.review.length + catalog.rejected.length + parsed.length > maxJsonCatalogEntries) {
    throw new Error('El catálogo no puede superar 1000 canales.');
  }
  const staged = parsed.map((item, index) => {
    const attributes = item.m3uMetadata?.attributes || {};
    const countries = (attributes['tvg-country'] || '').split(/[;,]/).map(code => code.trim()).filter(Boolean);
    const country = countryGroup({ countryTags: countries });
    try {
      return createChannelForReview({
        id: crypto.randomUUID(), name: item.name, originalName: item.m3uMetadata?.displayName || item.name,
        country: country === VARIED ? null : country, category: item.groupTitle || null, language: item.language || null,
        logo: item.tvgLogo || null, streamUrl: item.url, epgId: item.tvgId || null,
        source: { id: sourceId.trim(), originalId: item.tvgId || null }, metadata: attributes,
      });
    } catch (error) {
      throw new Error(`Canal ${index + 1}: ${error instanceof Error ? error.message : 'registro inválido.'}`);
    }
  });
  return { ...catalog, review: [...catalog.review, ...staged] };
}

function comparisonName(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es')
    .replace(/[._-]+/g, ' ').replace(/\b(?:hd|fhd|sd|4k)\b/g, ' ').replace(/\s+/g, ' ').trim();
}

function normalizedUrl(value: string): string {
  const url = new URL(value);
  url.hash = '';
  return url.href;
}

function findConflicts(channel: JsonChannel, others: JsonChannel[]): ChannelConflict[] {
  return others.flatMap(other => {
    const reasons: string[] = [];
    if (channel.id === other.id) reasons.push('mismo ID');
    if (channel.source.id === other.source.id && channel.source.originalId !== null && channel.source.originalId === other.source.originalId) {
      reasons.push('mismo ID original de fuente');
    }
    if (normalizedUrl(channel.streamUrl) === normalizedUrl(other.streamUrl)) reasons.push('misma URL');
    if (comparisonName(channel.name) === comparisonName(other.name) && channel.country === other.country && normalizedUrl(channel.streamUrl) !== normalizedUrl(other.streamUrl)) {
      reasons.push('posible alternativa');
    }
    return reasons.length ? [{ name: other.name, source: other.source.id, reasons }] : [];
  });
}

export function reviewConflicts(catalog: JsonCatalog, index: number): ChannelConflict[] {
  const channel = catalog.review[index];
  if (!channel) throw new Error('Canal de revisión inexistente.');
  return findConflicts(channel, [...catalog.channels, ...catalog.review.filter((_, position) => position !== index), ...catalog.rejected]);
}

export function channelConflicts(catalog: JsonCatalog, id: string): ChannelConflict[] {
  const channel = catalog.channels.find(item => item.id === id);
  if (!channel) throw new Error('Canal local inexistente.');
  return findConflicts(channel, [...catalog.channels.filter(item => item.id !== id), ...catalog.review, ...catalog.rejected]);
}

export function acceptReviewChannel(catalog: JsonCatalog, index: number): JsonCatalog {
  const channel = catalog.review[index];
  if (!channel) throw new Error('Canal de revisión inexistente.');
  if (catalog.channels.some(item => item.id === channel.id)) throw new Error('El ID ya existe en el catálogo local.');
  if (catalog.channels.some(item => item.source.id === channel.source.id && normalizedUrl(item.streamUrl) === normalizedUrl(channel.streamUrl))) {
    throw new Error('La URL de esta fuente ya existe en el catálogo local.');
  }
  return { ...catalog, channels: [...catalog.channels, { ...createChannelForReview(channel), enabled: true }], review: catalog.review.filter((_, position) => position !== index) };
}

export function rejectReviewChannel(catalog: JsonCatalog, index: number): JsonCatalog {
  const channel = catalog.review[index];
  if (!channel) throw new Error('Canal de revisión inexistente.');
  return { ...catalog, review: catalog.review.filter((_, position) => position !== index), rejected: [...catalog.rejected, channel] };
}

export function restoreRejectedChannel(catalog: JsonCatalog, index: number): JsonCatalog {
  const channel = catalog.rejected[index];
  if (!channel) throw new Error('Canal rechazado inexistente.');
  return { ...catalog, rejected: catalog.rejected.filter((_, position) => position !== index), review: [...catalog.review, channel] };
}

type ChannelEdits = Pick<JsonChannel, 'name' | 'country' | 'language' | 'category' | 'logo' | 'enabled'>;
export function editJsonChannel(catalog: JsonCatalog, id: string, edits: ChannelEdits, at: string): JsonCatalog {
  const channel = catalog.channels.find(item => item.id === id);
  if (!channel) throw new Error('Canal local inexistente.');
  const updated = parseJsonChannel({ ...channel, ...edits });
  const fields = (['name', 'country', 'language', 'category', 'logo', 'enabled'] as const).filter(field => channel[field] !== updated[field]);
  if (!fields.length) return catalog;
  const action = fields.length === 1 && fields[0] === 'enabled' ? (updated.enabled ? 'enable' : 'disable') : 'edit';
  const next = parseJsonChannel({ ...updated, history: [...channel.history, { at, action, fields }].slice(-30) });
  return { ...catalog, channels: catalog.channels.map(item => item.id === id ? next : item) };
}

export function recordJsonChannelCheck(catalog: JsonCatalog, id: string, result: Availability): JsonCatalog {
  const channel = catalog.channels.find(item => item.id === id);
  if (!channel) throw new Error('Canal local inexistente.');
  const previous = {
    status: channel.status, checkedAt: channel.lastChecked || undefined,
    statusAt: [channel.lastChecked, channel.lastPlayedAt].filter((date): date is string => !!date).sort().at(-1),
    lastPlayedAt: channel.lastPlayedAt || undefined,
    lastSuccessAt: channel.lastSuccessfulCheck || undefined, consecutiveFailures: channel.consecutiveFailures,
    consecutiveUnreachableChecks: channel.consecutiveUnreachableChecks,
    detail: '',
  };
  const next = mergeTvResult(previous, result);
  const updated = parseJsonChannel({ ...channel, status: next.status, lastChecked: next.checkedAt || null,
    lastSuccessfulCheck: next.lastSuccessAt || null, consecutiveFailures: next.consecutiveFailures || 0,
    consecutiveUnreachableChecks: next.consecutiveUnreachableChecks || 0 });
  return { ...catalog, channels: catalog.channels.map(item => item.id === id ? updated : item) };
}

export function confirmJsonChannelPlayback(catalog: JsonCatalog, id: string, url: string, at: string): JsonCatalog {
  const channel = catalog.channels.find(item => item.id === id);
  if (!channel || !channel.enabled || channel.streamUrl !== url) return catalog;
  const latest = [channel.lastChecked, channel.lastPlayedAt].filter((date): date is string => !!date).sort().at(-1);
  if (latest && latest > at) return catalog;
  const updated = parseJsonChannel({
    ...channel, status: 'active', lastPlayedAt: at, playbackVerified: true,
    consecutiveFailures: 0, consecutiveUnreachableChecks: 0,
  });
  return { ...catalog, channels: catalog.channels.map(item => item.id === id ? updated : item) };
}
