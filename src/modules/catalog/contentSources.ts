import { emptyJsonCatalog, localTvChannels, stageJsonChannels, stageM3uChannels } from './jsonCatalog';
import { parseJsonChannel } from './jsonChannel';
import type { JsonChannel } from './jsonChannel';
import { classifyVod } from '../../shared/vodModel';
import type { VodEntry } from '../../shared/vodModel';
import { countryGroup, VARIED } from '../tv/tvCountries';

export type ContentDestination = 'live_tv' | 'movies' | 'series' | 'radio';
export type VodDestination = 'movies' | 'series';
export type ContentSource = {
  id: string;
  name: string;
  url: string | null;
  destination: ContentDestination;
  country: string | null;
  category: string | null;
  enabled: boolean;
  format: 'm3u' | 'json' | null;
  updatedAt: string | null;
  error: string | null;
  mixed?: boolean;
  duplicates?: number;
  records: { channel: JsonChannel; missing: boolean; contentType?: VodDestination | null }[];
};
export const contentSourcesKey = 'm3ua:content-sources:v1';

export function sourceUrl(value: string): string {
  if (value.length > 3000 || value !== value.trim()) throw new Error('La dirección no es válida.');
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('Introduce una dirección HTTP o HTTPS válida.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      (url.port && url.port !== '80' && url.port !== '443')) throw new Error('La dirección no está permitida.');
  if ([...url.searchParams.keys()].some(key => /^(?:token|pass(?:word)?|auth(?:orization)?|signature|secret|api[_-]?key|jwt)$/i.test(key))) {
    throw new Error('No se admiten direcciones con credenciales.');
  }
  return value;
}

function sourceText(value: unknown, label: string, optional = false): string | null {
  if (optional && (value === null || value === '')) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throw new Error(`${label} no es válido.`);
  return value.trim();
}

export function readContentSources(raw: string | null): ContentSource[] {
  if (raw === null) return [];
  const data: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''));
  if (!Array.isArray(data) || data.length > 100) throw new Error('Las fuentes guardadas no son válidas.');
  const ids = new Set<string>();
  return data.map(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Una fuente guardada no es válida.');
    const item = value as Record<string, unknown>;
    const id = sourceText(item.id, 'El identificador')!;
    if (ids.has(id)) throw new Error('Hay fuentes con identificadores repetidos.');
    ids.add(id);
    if (!['live_tv', 'movies', 'series', 'radio'].includes(String(item.destination)) || typeof item.enabled !== 'boolean' ||
        (item.format !== null && item.format !== 'm3u' && item.format !== 'json') || !Array.isArray(item.records) || item.records.length > 1000 ||
        (item.mixed !== undefined && typeof item.mixed !== 'boolean') ||
        (item.mixed === true && item.destination !== 'movies' && item.destination !== 'series') ||
        (item.duplicates !== undefined && (!Number.isSafeInteger(item.duplicates) || Number(item.duplicates) < 0)) ||
        (item.updatedAt !== null && (typeof item.updatedAt !== 'string' || !Number.isFinite(Date.parse(item.updatedAt))))) {
      throw new Error('Una fuente guardada no es válida.');
    }
    const country = sourceText(item.country, 'El país', true);
    if (country && countryGroup({ countries: [country] }) === VARIED) throw new Error('El país debe ser un código ISO válido.');
    const recordIds = new Set<string>();
    return {
      id, name: sourceText(item.name, 'El nombre')!,
      url: item.url === null ? null : sourceUrl(String(item.url)),
      destination: item.destination as ContentDestination,
      country: country?.toUpperCase() || null, category: sourceText(item.category, 'La categoría', true),
      enabled: item.enabled, format: item.format === 'm3u' || item.format === 'json' ? item.format : null, updatedAt: item.updatedAt as string | null,
      error: sourceText(item.error, 'El error', true),
      ...(item.mixed === true ? { mixed: true } : {}),
      ...(typeof item.duplicates === 'number' ? { duplicates: item.duplicates } : {}),
      records: item.records.map(record => {
        if (!record || typeof record !== 'object' || typeof record.missing !== 'boolean') throw new Error('Un registro guardado no es válido.');
        if (record.contentType !== undefined && record.contentType !== null && record.contentType !== 'movies' && record.contentType !== 'series') throw new Error('El tipo del registro no es válido.');
        if (item.mixed === true && record.contentType === undefined) throw new Error('Falta el tipo de un registro mixto.');
        if (item.mixed !== true && record.contentType !== undefined) throw new Error('El tipo del registro no corresponde a la fuente.');
        const channel = parseJsonChannel(record.channel);
        if (channel.source.id !== id || recordIds.has(channel.id)) throw new Error('Los registros de la fuente no son válidos.');
        recordIds.add(channel.id);
        return { channel, missing: record.missing, ...(record.contentType !== undefined ? { contentType: record.contentType as VodDestination | null } : {}) };
      }),
    };
  });
}

export function createContentSource(input: Pick<ContentSource, 'name' | 'url' | 'destination' | 'country' | 'category'>, id: string): ContentSource {
  const source = { ...input, id, enabled: true, format: null, updatedAt: null, error: null, records: [] };
  return readContentSources(JSON.stringify([source]))[0];
}

function declaredDestination(channel: JsonChannel): ContentDestination | null {
  const category = (channel.category || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
  if (/\b(?:s\d{1,2}\s*e\d{1,3}|\d{1,2}x\d{1,3})\b/i.test(channel.originalName)) return 'series';
  if (/^(?:series?|seriados?)(?:\s|$)/.test(category)) return 'series';
  if (/^(?:peliculas?|filmes?|movies?)(?:\s|$)/.test(category)) return 'movies';
  if (/^(?:tv|television|live|canais|canales)(?:\s|$)/.test(category)) return 'live_tv';
  if (/^(?:radio|emisoras?)(?:\s|$)/.test(category)) return 'radio';
  return null;
}

function mixedVodDestination(channel: JsonChannel, explicit?: VodDestination): VodDestination | null {
  const category = (channel.category || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
  const series = /^(?:series?|seriados?)(?:\s|$)/.test(category) || /\b(?:s\d{1,2}\s*e\d{1,3}|\d{1,2}x\d{1,3})\b/i.test(channel.originalName);
  const movie = /^(?:peliculas?|filmes?|movies?)(?:\s|$)/.test(category);
  if ((series && movie) || (explicit === 'movies' && series) || (explicit === 'series' && movie)) return null;
  return explicit || (series ? 'series' : movie ? 'movies' : null);
}

export function updateContentSource(source: ContentSource, raw: string, at: string): ContentSource {
  if (/^#EXT-X-/m.test(raw)) throw new Error('Este enlace es un flujo HLS, no una lista de contenidos.');
  const isJson = /^[\s\uFEFF]*[\[{]/.test(raw);
  const normalizeUrl = (value: string) => { const url = new URL(value); url.hash = ''; return url.href; };
  let parsed: JsonChannel[];
  const importedEnabled = new Map<string, boolean>();
  const explicitTypes = new Map<string, Set<VodDestination>>();
  const vodSource = source.destination === 'movies' || source.destination === 'series';
  if (isJson) {
    if (raw.length > 1024 * 1024) throw new Error('El archivo JSON supera 1 MiB.');
    const data: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''));
    let entries: unknown;
    if (Array.isArray(data)) entries = data;
    else if (data && typeof data === 'object' && 'version' in data && data.version === 1 && 'type' in data &&
      data.type === source.destination && 'records' in data) entries = data.records;
    else throw new Error('El catálogo JSON no es compatible con el tipo de esta fuente.');
    if (!Array.isArray(entries) || entries.length > 1000) throw new Error('El catálogo JSON no puede superar 1000 registros.');
    const normalized = entries.map(entry => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !('id' in entry) || typeof entry.id !== 'string' ||
          !('source' in entry) || !entry.source || typeof entry.source !== 'object' || Array.isArray(entry.source) ||
          !('id' in entry.source) || typeof entry.source.id !== 'string') throw new Error('Un registro JSON no tiene origen o identificador válido.');
      if ('type' in entry && entry.type !== source.destination &&
          !(vodSource && (entry.type === 'movies' || entry.type === 'series'))) throw new Error('El catálogo contiene contenido de otro tipo.');
      if ('metadata' in entry && (!entry.metadata || typeof entry.metadata !== 'object' || Array.isArray(entry.metadata))) throw new Error('Los metadatos de un registro no son válidos.');
      const originalSource = entry.source as { id: string; originalId?: unknown };
      if ('enabled' in entry && typeof entry.enabled !== 'boolean') throw new Error('La habilitación de un registro no es válida.');
      if ('streamUrl' in entry && typeof entry.streamUrl === 'string' && !importedEnabled.has(entry.streamUrl)) {
        importedEnabled.set(entry.streamUrl, !('enabled' in entry) || entry.enabled === true);
      }
      if ('streamUrl' in entry && typeof entry.streamUrl === 'string' && 'type' in entry &&
          (entry.type === 'movies' || entry.type === 'series')) {
        const types = explicitTypes.get(entry.streamUrl) || new Set<VodDestination>();
        types.add(entry.type);
        explicitTypes.set(entry.streamUrl, types);
      }
      return {
        ...entry, id: crypto.randomUUID(),
        source: { id: source.id, originalId: typeof originalSource.originalId === 'string' ? originalSource.originalId : entry.id },
        metadata: { ...('metadata' in entry && entry.metadata && typeof entry.metadata === 'object' && !Array.isArray(entry.metadata) ? entry.metadata : {}), 'm3ua-original-source': originalSource.id },
      };
    });
    parsed = normalized.length ? stageJsonChannels(emptyJsonCatalog(), JSON.stringify(normalized)).review : [];
  } else parsed = stageM3uChannels(emptyJsonCatalog(), raw, source.id).review;
  const explicitType = (url: string): VodDestination | undefined => {
    const types = explicitTypes.get(url);
    return types?.size === 1 ? types.values().next().value : undefined;
  };
  const hints = new Map<string, Set<VodDestination>>();
  for (const channel of parsed) {
    const key = normalizeUrl(channel.streamUrl);
    const values = hints.get(key) || new Set<VodDestination>();
    const categoryHint = mixedVodDestination(channel);
    if (categoryHint) values.add(categoryHint);
    for (const explicit of explicitTypes.get(channel.streamUrl) || []) values.add(explicit);
    hints.set(key, values);
  }
  const detectedTypes = new Set(parsed.map(channel => mixedVodDestination(channel, explicitType(channel.streamUrl))).filter((type): type is VodDestination => type !== null));
  const conflict = parsed.some(channel => {
    const declared = declaredDestination(channel);
    return (declared === 'movies' || declared === 'series' || explicitTypes.has(channel.streamUrl)) &&
      mixedVodDestination(channel, explicitType(channel.streamUrl)) === null;
  });
  const mixed = vodSource && (!!source.mixed || conflict || [...hints.values()].some(values => values.size > 1) || (detectedTypes.has('movies') && detectedTypes.has('series')));
  const previous = new Map(source.records.map(record => [normalizeUrl(record.channel.streamUrl), record]));
  const seen = new Set<string>();
  let duplicates = 0;
  const records = parsed.flatMap(channel => {
    const declared = declaredDestination(channel);
    const explicit = explicitType(channel.streamUrl);
    if (explicit && explicit !== source.destination && !mixed) throw new Error(`La lista contiene contenido identificado como otro tipo: ${channel.name}.`);
    if (declared && declared !== source.destination && !(mixed && (declared === 'movies' || declared === 'series'))) {
      throw new Error(`La lista contiene contenido identificado como otro tipo: ${channel.name}. Crea una fuente separada para cada tipo.`);
    }
    sourceUrl(channel.streamUrl);
    if (channel.logo) sourceUrl(channel.logo);
    const key = normalizeUrl(channel.streamUrl);
    if (seen.has(key)) { duplicates++; return []; }
    seen.add(key);
    const old = previous.get(key);
    const contentType = mixed ? old?.contentType !== undefined ? old.contentType : (hints.get(key)?.size || 0) > 1 ? null : mixedVodDestination(channel, explicit) : undefined;
    if (old) return [{ ...old, missing: false, ...(mixed ? { contentType } : {}) }];
    return [{ channel: { ...channel, country: channel.country || source.country, category: channel.category || source.category, enabled: importedEnabled.get(channel.streamUrl) ?? true }, missing: false, ...(mixed ? { contentType } : {}) }];
  });
  for (const record of source.records) if (!seen.has(normalizeUrl(record.channel.streamUrl))) records.push({
    ...record, missing: true, ...(mixed ? { contentType: record.contentType !== undefined ? record.contentType : mixedVodDestination(record.channel) } : {}),
  });
  if (records.length > 1000) throw new Error('La fuente supera 1000 registros, incluidos los pendientes de revisión.');
  return { ...source, format: isJson ? 'json' : 'm3u', updatedAt: at, error: null, records, ...(mixed ? { mixed: true } : {}), ...(source.destination !== 'radio' ? { duplicates } : {}) };
}

export type LocalVodEntry = VodEntry & { localSource: { id: string; logo: string | null } };

export function sourceTvChannels(sources: ContentSource[], destination: 'live_tv' | 'radio' = 'live_tv') {
  const managed = sources.filter(source => source.enabled && source.destination === destination);
  const projected = localTvChannels({ version: 2, review: [], rejected: [], channels: managed.flatMap(source => source.records.filter(item => !item.missing).map(item => item.channel)) });
  const states = { ...projected.availability };
  const channels = projected.channels.map(channel => {
    const source = managed.find(item => item.id === channel.localChannel?.source.id);
    if (!source || !channel.localChannel) throw new Error('El canal no pertenece a una fuente habilitada.');
    const id = `source:${source.id}:${channel.localChannel.id}`;
    const alternatives = channel.alternatives.map((alternative, index) => {
      const alternativeId = index === 0 ? id : `${id}:${index}`;
      states[alternativeId] = states[alternative.id];
      delete states[alternative.id];
      return { ...alternative, id: alternativeId };
    });
    return { ...channel, id, alternatives, managedSource: { id: source.id, name: source.name } };
  });
  return { channels, availability: states };
}

export function sourceVodEntries(sources: ContentSource[]): LocalVodEntry[] {
  return sources.filter(source => source.enabled && (source.destination === 'movies' || source.destination === 'series')).flatMap(source =>
    source.records.filter(record => !record.missing && record.channel.enabled && (!source.mixed || record.contentType)).flatMap(({ channel, contentType }) => {
      const destination = source.mixed ? contentType : source.destination;
      const id = channel.id.replace(/-/g, '').repeat(2);
      if (!/^[a-f0-9]{64}$/i.test(id)) return [];
      const entry = classifyVod({
        name: channel.name, url: channel.streamUrl, tvgLogo: channel.logo || undefined,
        groupTitle: destination === 'series' ? 'series' : 'movies',
        subGroup: channel.metadata.seriesName || channel.metadata['pltv-subgroup'],
        m3uMetadata: { displayName: channel.originalName, attributes: channel.metadata },
      }, id, source.name);
      if (!entry) return [];
      const { url, poster, m3uMetadata, ...visible } = entry;
      const number = (value: string | undefined) => value && /^\d{1,3}$/.test(value) ? Number(value) : undefined;
      const season = number(channel.metadata.season) ?? entry.season;
      const episode = number(channel.metadata.episode) ?? entry.episode;
      return [{
        ...visible,
        kind: destination === 'movies' ? 'movie' : episode !== undefined ? 'episode' : 'series',
        season, episode,
        category: channel.category || entry.category,
        categories: channel.category ? [channel.category] : entry.categories,
        localSource: { id: source.id, logo: poster || null },
      }];
    }));
}
