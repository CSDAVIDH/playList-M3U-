import liveTvSeed from '../../../data/live-tv.json';
import moviesSeed from '../../../data/movies.json';
import seriesSeed from '../../../data/series.json';
import radioSeed from '../../../data/radio.json';
import { createChannelForReview, parseJsonChannel } from './jsonChannel';
import type { JsonChannel } from './jsonChannel';
import { sourceUrl } from './contentSources';
import { classifyVod } from '../../shared/vodModel';
import type { LocalVodEntry } from './contentSources';
import { localTvChannels } from './jsonCatalog';

export type IndividualType = 'live_tv' | 'movies' | 'series' | 'radio';
export type IndividualFormat = 'hls' | 'mp4' | 'webm' | 'mp3' | 'audio' | 'other' | 'unknown';
export type IndividualRecord = JsonChannel & { type: IndividualType; format: IndividualFormat };
export type IndividualFile = { version: 1; type: IndividualType; records: IndividualRecord[] };
export const individualKey = 'm3ua:individual-content:v1';
export const individualTypes: IndividualType[] = ['live_tv', 'movies', 'series', 'radio'];

export function detectIndividualFormat(value: string): IndividualFormat {
  const path = new URL(sourceUrl(value)).pathname.toLowerCase();
  if (path.endsWith('.m3u8')) return 'hls';
  if (/\.(mp4|m4v)$/.test(path)) return 'mp4';
  if (path.endsWith('.webm')) return 'webm';
  if (path.endsWith('.mp3')) return 'mp3';
  if (/\.(aac|m4a|ogg|oga|opus|wav|flac)$/.test(path)) return 'audio';
  if (/\.(mov|ogv|ts)$/.test(path)) return 'other';
  return 'unknown';
}

function isIndividualType(value: unknown): value is IndividualType {
  return individualTypes.some(type => type === value);
}

export function parseIndividualRecord(value: unknown, imported = false): IndividualRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('type' in value) || !isIndividualType(value.type)) throw new Error('El tipo de contenido no es válido.');
  if (imported && (!('enabled' in value) || typeof value.enabled !== 'boolean')) throw new Error('La habilitación del contenido no es válida.');
  const channel = imported ? createChannelForReview(value) : parseJsonChannel(value);
  sourceUrl(channel.streamUrl);
  if (channel.logo) sourceUrl(channel.logo);
  const format = detectIndividualFormat(channel.streamUrl);
  const metadata = channel.metadata;
  for (const key of ['year', 'season', 'episode']) {
    if (metadata[key] && (!/^\d{1,4}$/.test(metadata[key]) || Number(metadata[key]) > (key === 'year' ? 2100 : 999))) {
      throw new Error(`El campo ${key} no es válido.`);
    }
  }
  return { ...channel, enabled: imported ? 'enabled' in value && value.enabled === true : channel.enabled, type: value.type, format };
}

export function createIndividual(value: unknown): IndividualRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('El contenido no es válido.');
  return parseIndividualRecord({ ...value, enabled: true }, true);
}

export function readIndividualFile(raw: string, imported = false): IndividualFile {
  if (raw.length > 5 * 1024 * 1024) throw new Error('El catálogo supera 5 MiB.');
  const data: unknown = JSON.parse(raw);
  if (!data || typeof data !== 'object' || Array.isArray(data) || !('version' in data) || data.version !== 1 ||
      !('type' in data) || !isIndividualType(data.type) || !('records' in data) || !Array.isArray(data.records) || data.records.length > 4000) {
    throw new Error('El archivo no es un catálogo compatible.');
  }
  const records = data.records.map(record => parseIndividualRecord(record, imported));
  if (records.some(record => record.type !== data.type)) throw new Error('El catálogo contiene tipos de contenido diferentes.');
  if (new Set(records.map(record => record.id)).size !== records.length) throw new Error('El catálogo contiene identificadores repetidos.');
  return { version: 1, type: data.type, records };
}

export function initialIndividuals(): IndividualRecord[] {
  return [liveTvSeed, moviesSeed, seriesSeed, radioSeed].flatMap(seed => readIndividualFile(JSON.stringify(seed), true).records);
}

export function readIndividuals(raw: string | null): IndividualRecord[] {
  if (!raw) return [];
  const data: unknown = JSON.parse(raw);
  if (!Array.isArray(data) || data.length > 4000) throw new Error('Los contenidos guardados no son válidos.');
  const records = data.map(record => parseIndividualRecord(record));
  if (new Set(records.map(record => record.id)).size !== records.length) throw new Error('Hay identificadores repetidos.');
  return records;
}

export function combineIndividuals(initial: IndividualRecord[], saved: IndividualRecord[]): IndividualRecord[] {
  const result = new Map(initial.map(record => [record.id, record]));
  saved.forEach(record => result.set(record.id, record));
  return Array.from(result.values());
}

export function individualUrlKey(url: string): string {
  const parsed = new URL(url);
  parsed.hash = '';
  return parsed.href;
}

export function individualDuplicates(record: IndividualRecord, records: IndividualRecord[]): IndividualRecord[] {
  return records.filter(other => other.id !== record.id && individualUrlKey(other.streamUrl) === individualUrlKey(record.streamUrl));
}

export function importIndividuals(current: IndividualRecord[], file: IndividualFile): { records: IndividualRecord[]; duplicates: number } {
  const records = [...current];
  let duplicates = 0;
  for (const record of file.records) {
    if (records.some(item => item.id === record.id || individualUrlKey(item.streamUrl) === individualUrlKey(record.streamUrl))) {
      duplicates++;
    } else records.push(record);
  }
  return { records, duplicates };
}

export function individualFile(type: IndividualType, records: IndividualRecord[]): IndividualFile {
  return { version: 1, type, records: records.filter(record => record.type === type) };
}

export function individualLiveChannels(records: IndividualRecord[], type: 'live_tv' | 'radio') {
  const selected = records.filter(record => record.type === type && record.enabled);
  const projected = localTvChannels({ version: 2, review: [], rejected: [], channels: selected });
  const availability = { ...projected.availability };
  const channels = projected.channels.map(channel => {
    const id = `individual:${channel.localChannel!.id}`;
    availability[id] = availability[channel.id];
    delete availability[channel.id];
    return { ...channel, id, alternatives: [{ ...channel.alternatives[0], id }], managedSource: { id: channel.localChannel!.source.id, name: channel.localChannel!.source.id }, individualId: channel.localChannel!.id };
  });
  return { channels, availability };
}

export function individualVodEntries(records: IndividualRecord[]): LocalVodEntry[] {
  return records.filter(record => record.enabled && (record.type === 'movies' || record.type === 'series')).flatMap(record => {
    const entry = classifyVod({
      name: record.name, url: record.streamUrl, tvgLogo: record.logo || undefined,
      groupTitle: record.type === 'series' ? 'series' : 'movies',
      subGroup: record.metadata.seriesName,
      m3uMetadata: { displayName: record.originalName, attributes: record.metadata },
    }, `individual:${encodeURIComponent(record.id)}`, record.source.id);
    if (!entry) return [];
    const { url, poster, m3uMetadata, ...visible } = entry;
    return [{
      ...visible,
      kind: record.type === 'movies' ? 'movie' : record.metadata.episode ? 'episode' : 'series',
      seriesName: record.metadata.seriesName || entry.seriesName,
      season: record.metadata.season ? Number(record.metadata.season) : entry.season,
      episode: record.metadata.episode ? Number(record.metadata.episode) : entry.episode,
      description: record.metadata.description || entry.description,
      category: record.category || entry.category,
      categories: record.category ? [record.category] : entry.categories,
      language: record.language || undefined,
      localSource: { id: record.source.id, logo: poster || null },
    }];
  });
}
