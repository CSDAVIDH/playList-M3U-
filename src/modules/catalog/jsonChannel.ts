import type { TvStatus } from '../tv/tvAvailability';
import { countryGroup, VARIED } from '../tv/tvCountries';

export type JsonChannel = {
  id: string;
  name: string;
  originalName: string;
  country: string | null;
  category: string | null;
  language: string | null;
  logo: string | null;
  streamUrl: string;
  epgId: string | null;
  source: { id: string; originalId: string | null };
  provenance?: { sourceId: string; originalId: string | null }[];
  streamAlternatives?: { url: string; sourceIds: string[] }[];
  status: TvStatus;
  lastChecked: string | null;
  lastSuccessfulCheck: string | null;
  lastPlayedAt: string | null;
  consecutiveFailures: number;
  consecutiveUnreachableChecks: number;
  playbackVerified: boolean;
  licenseVerified: boolean;
  redistributionAllowed: boolean;
  enabled: boolean;
  metadata: Record<string, string>;
  history: { at: string; action: 'edit' | 'enable' | 'disable'; fields: string[] }[];
};

function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${field} debe ser un objeto.`);
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) throw new Error(`${field} no es válido.`);
  return value.trim().replace(/\s+/g, ' ');
}

function optionalText(value: unknown, field: string): string | null {
  return value === null || value === undefined ? null : text(value, field);
}

function identifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) throw new Error(`${field} no es válido.`);
  return value;
}

function mediaUrl(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length > 8192 || value !== value.trim()) throw new Error(`${field} no es una URL válida.`);
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(`${field} no es una URL válida.`); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error(`${field} no es una URL válida.`);
  return value;
}

function date(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new Error(`${field} no es una fecha ISO válida.`);
  }
  return value;
}

function flag(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${field} debe ser booleano.`);
  return value;
}

function metadata(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  const data = object(value, 'metadata');
  const entries = Object.entries(data);
  if (entries.length > 100) throw new Error('metadata contiene demasiados atributos.');
  return Object.fromEntries(entries.map(([key, item]) => {
    if (typeof item !== 'string' || item.length > 2048) throw new Error('Un atributo de metadata no es válido.');
    return [identifier(key, 'metadata'), item];
  }));
}

function history(value: unknown): JsonChannel['history'] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 30) throw new Error('El historial no es válido.');
  return value.map(item => {
    const entry = object(item, 'historial');
    const at = date(entry.at, 'historial.at');
    if (!at || (entry.action !== 'edit' && entry.action !== 'enable' && entry.action !== 'disable') ||
        !Array.isArray(entry.fields) || entry.fields.some(field => typeof field !== 'string' ||
          !['name', 'country', 'language', 'category', 'logo', 'enabled'].includes(field))) throw new Error('El historial no es válido.');
    return { at, action: entry.action, fields: entry.fields };
  });
}

function provenance(value: unknown): NonNullable<JsonChannel['provenance']> {
  if (!Array.isArray(value) || value.length > 100) throw new Error('La procedencia adicional no es válida.');
  return value.map(item => {
    const entry = object(item, 'procedencia');
    return { sourceId: identifier(entry.sourceId, 'procedencia.sourceId').trim(),
      originalId: entry.originalId == null ? null : identifier(entry.originalId, 'procedencia.originalId') };
  });
}

function streamAlternatives(value: unknown, mainUrl: string): NonNullable<JsonChannel['streamAlternatives']> {
  if (!Array.isArray(value) || !value.length || value.length > 100) throw new Error('Las alternativas no son válidas.');
  const entries = value.map(item => {
    const entry = object(item, 'alternativa');
    if (!Array.isArray(entry.sourceIds) || !entry.sourceIds.length || entry.sourceIds.length > 100) {
      throw new Error('Las fuentes de la alternativa no son válidas.');
    }
    return { url: mediaUrl(entry.url, 'alternativa.url'),
      sourceIds: entry.sourceIds.map(id => identifier(id, 'alternativa.sourceId').trim()) };
  });
  if (entries[0].url !== mainUrl || new Set(entries.map(entry => {
    const url = new URL(entry.url);
    url.hash = '';
    return url.href;
  })).size !== entries.length) throw new Error('Las alternativas contienen URLs repetidas o una URL principal distinta.');
  return entries;
}

export function parseJsonChannel(value: unknown): JsonChannel {
  const entry = object(value, 'Canal');
  const source = object(entry.source, 'source');
  const country = optionalText(entry.country, 'country');
  const normalizedCountry = country === null ? null : countryGroup({ countries: [country] });
  if (normalizedCountry === VARIED) throw new Error('country debe ser un código ISO de país.');
  if (entry.status !== 'active' && entry.status !== 'inactive' && entry.status !== 'pending') throw new Error('status no es válido.');
  if (!Number.isSafeInteger(entry.consecutiveFailures) || Number(entry.consecutiveFailures) < 0) throw new Error('consecutiveFailures no es válido.');
  const unreachable = entry.consecutiveUnreachableChecks ?? 0;
  if (!Number.isSafeInteger(unreachable) || Number(unreachable) < 0) throw new Error('consecutiveUnreachableChecks no es válido.');
  const lastChecked = date(entry.lastChecked, 'lastChecked');
  const lastPlayedAt = date(entry.lastPlayedAt ?? null, 'lastPlayedAt');
  const streamUrl = mediaUrl(entry.streamUrl, 'streamUrl');
  return {
    id: identifier(entry.id, 'id').trim(),
    name: text(entry.name, 'name'),
    originalName: identifier(entry.originalName ?? entry.name, 'originalName'),
    country: normalizedCountry,
    category: optionalText(entry.category, 'category'),
    language: optionalText(entry.language, 'language'),
    logo: entry.logo === null ? null : mediaUrl(entry.logo, 'logo'),
    streamUrl,
    epgId: optionalText(entry.epgId, 'epgId'),
    source: {
      id: identifier(source.id, 'source.id').trim(),
      originalId: source.originalId === null || source.originalId === undefined ? null : identifier(source.originalId, 'source.originalId'),
    },
    ...(entry.provenance === undefined ? {} : { provenance: provenance(entry.provenance) }),
    ...(entry.streamAlternatives === undefined ? {} : { streamAlternatives: streamAlternatives(entry.streamAlternatives, streamUrl) }),
    status: lastChecked || (entry.status === 'active' && lastPlayedAt) ? entry.status : 'pending',
    lastChecked,
    lastSuccessfulCheck: date(entry.lastSuccessfulCheck, 'lastSuccessfulCheck'),
    lastPlayedAt,
    consecutiveFailures: Number(entry.consecutiveFailures),
    consecutiveUnreachableChecks: Number(unreachable),
    playbackVerified: flag(entry.playbackVerified, 'playbackVerified'),
    licenseVerified: flag(entry.licenseVerified, 'licenseVerified'),
    redistributionAllowed: flag(entry.redistributionAllowed, 'redistributionAllowed'),
    enabled: entry.enabled === undefined ? true : flag(entry.enabled, 'enabled'),
    metadata: metadata(entry.metadata),
    history: history(entry.history),
  };
}

export function createChannelForReview(value: unknown): JsonChannel {
  const entry = object(value, 'Canal');
  return parseJsonChannel({
    ...entry,
    logo: entry.logo ?? null,
    status: 'pending',
    lastChecked: null,
    lastSuccessfulCheck: null,
    lastPlayedAt: null,
    consecutiveFailures: 0,
    consecutiveUnreachableChecks: 0,
    playbackVerified: false,
    licenseVerified: false,
    redistributionAllowed: false,
    enabled: false,
    history: [],
  });
}

export function hasPublicationRights(channel: JsonChannel): boolean {
  return channel.licenseVerified && channel.redistributionAllowed;
}
