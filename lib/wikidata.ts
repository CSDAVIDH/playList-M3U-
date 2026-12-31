import { getRemote, RemoteResponse } from './remote';

const endpoint = 'https://www.wikidata.org/w/api.php';
const filmTypes = new Set(['Q11424', 'Q506240']);
const seriesTypes = new Set(['Q5398426', 'Q1259759']);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const labelKey = (value: string) => value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toLocaleLowerCase('es');

export type WikidataLookup = {
  status: 'matched' | 'not-found' | 'ambiguous';
  source: 'Wikidata';
  attribution: 'Wikidata, datos estructurados CC0';
  sourceUrl?: string;
  description?: string;
  year?: number;
  genres?: string[];
  durationSeconds?: number;
};

function getClaims(entity: Record<string, unknown>, property: string): Record<string, unknown>[] {
  const claims = record(entity.claims) ? entity.claims[property] : undefined;
  return Array.isArray(claims) ? claims.filter(record) : [];
}

function claimValue(claim: Record<string, unknown>): unknown {
  const main = record(claim.mainsnak) ? claim.mainsnak : undefined;
  return main && record(main.datavalue) ? main.datavalue.value : undefined;
}

function entityIds(claims: Record<string, unknown>[]): string[] {
  return claims.flatMap(claim => {
    const value = claimValue(claim);
    return record(value) && typeof value.id === 'string' && /^Q\d+$/.test(value.id) ? [value.id] : [];
  });
}

function label(entity: Record<string, unknown>): string | undefined {
  const labels = record(entity.labels) ? entity.labels : undefined;
  for (const language of ['es', 'en']) {
    const localized = labels && record(labels[language]) ? labels[language] : undefined;
    if (localized && typeof localized.value === 'string') return localized.value;
  }
  return undefined;
}

function description(entity: Record<string, unknown>): string | undefined {
  const descriptions = record(entity.descriptions) ? entity.descriptions : undefined;
  for (const language of ['es', 'en']) {
    const localized = descriptions && record(descriptions[language]) ? descriptions[language] : undefined;
    if (localized && typeof localized.value === 'string') {
      const value = localized.value.trim();
      if (value && value.length <= 1000) return value;
    }
  }
  return undefined;
}

function yearFrom(entity: Record<string, unknown>): number | undefined {
  for (const property of ['P577', 'P580']) {
    for (const claim of getClaims(entity, property)) {
      const value = claimValue(claim);
      if (!record(value) || typeof value.time !== 'string' || typeof value.precision !== 'number' || value.precision < 9) continue;
      const year = /^\+((?:18|19|20)\d{2})-/.exec(value.time)?.[1];
      if (year) return Number(year);
    }
  }
  return undefined;
}

function durationFrom(entity: Record<string, unknown>): number | undefined {
  const claim = getClaims(entity, 'P2047')[0];
  const value = claim && claimValue(claim);
  if (!record(value) || typeof value.amount !== 'string' || typeof value.unit !== 'string') return undefined;
  const amount = Number(value.amount.replace(/^\+/, ''));
  const unit = value.unit.split('/').at(-1);
  const factor = unit === 'Q7727' ? 60 : unit === 'Q25235' ? 1 : unit === 'Q11574' ? 3600 : undefined;
  if (!factor || !Number.isFinite(amount) || amount <= 0 || amount > 1000) return undefined;
  return Math.round(amount * factor);
}

async function fetchJson(url: string, get: (url: string, signal: AbortSignal, limit: number) => Promise<RemoteResponse>): Promise<Record<string, unknown>> {
  const response = await get(url, AbortSignal.timeout(10_000), 1024 * 1024);
  const completeRange = response.status === 206 && response.headers?.['content-range'] === `bytes 0-${response.body.length - 1}/${response.body.length}`;
  if ((response.status !== 200 && !completeRange) || response.truncated) throw new Error('Wikidata devolvió una respuesta incompleta.');
  const data: unknown = JSON.parse(response.body.toString('utf8'));
  if (!record(data) || data.error) throw new Error('Wikidata devolvió una respuesta inválida.');
  return data;
}

export async function lookupWikidata(
  title: string,
  kind: 'movie' | 'series',
  get: (url: string, signal: AbortSignal, limit: number) => Promise<RemoteResponse> =
    (url, signal, limit) => getRemote(url, signal, limit, undefined, 0, ['www.wikidata.org']),
): Promise<WikidataLookup> {
  const query = title.trim();
  if (!query || query.length > 200) throw new Error('El título para consultar metadatos no es válido.');
  const searchUrl = new URL(endpoint);
  searchUrl.search = new URLSearchParams({
    action: 'wbsearchentities', search: query, language: 'es', uselang: 'es', type: 'item', limit: '10', format: 'json',
  }).toString();
  const search = await fetchJson(searchUrl.href, get);
  const hits = Array.isArray(search.search) ? search.search : [];
  const exactIds = Array.from(new Set(hits.flatMap(hit =>
    record(hit) && typeof hit.id === 'string' && /^Q\d+$/.test(hit.id) && typeof hit.label === 'string' &&
    labelKey(hit.label) === labelKey(query) ? [hit.id] : [],
  )));
  const base = { source: 'Wikidata' as const, attribution: 'Wikidata, datos estructurados CC0' as const };
  if (!exactIds.length) return { ...base, status: 'not-found' };

  const entitiesUrl = new URL(endpoint);
  entitiesUrl.search = new URLSearchParams({
    action: 'wbgetentities', ids: exactIds.join('|'), props: 'claims|labels|descriptions', languages: 'es|en', format: 'json',
  }).toString();
  const entitiesResponse = await fetchJson(entitiesUrl.href, get);
  const entities = record(entitiesResponse.entities) ? Object.entries(entitiesResponse.entities) : [];
  const allowedTypes = kind === 'movie' ? filmTypes : seriesTypes;
  const matches = entities.filter(([id, value]) => /^Q\d+$/.test(id) && record(value) &&
    entityIds(getClaims(value, 'P31')).some(type => allowedTypes.has(type)));
  if (matches.length !== 1) return { ...base, status: matches.length ? 'ambiguous' : 'not-found' };

  const [id, value] = matches[0];
  if (!record(value)) return { ...base, status: 'not-found' };
  const genresIds = Array.from(new Set(entityIds(getClaims(value, 'P136'))));
  let genres: string[] = [];
  if (genresIds.length) {
    const genreUrl = new URL(endpoint);
    genreUrl.search = new URLSearchParams({
      action: 'wbgetentities', ids: genresIds.slice(0, 20).join('|'), props: 'labels', languages: 'es|en', format: 'json',
    }).toString();
    const genreResponse = await fetchJson(genreUrl.href, get);
    const genreEntities = record(genreResponse.entities) ? Object.values(genreResponse.entities) : [];
    genres = Array.from(new Set(genreEntities.flatMap(item => record(item) ? [label(item)].filter((value): value is string => !!value) : [])));
  }

  return {
    ...base,
    status: 'matched',
    sourceUrl: `https://www.wikidata.org/wiki/${id}`,
    description: description(value),
    year: yearFrom(value),
    genres: genres.length ? genres : undefined,
    durationSeconds: kind === 'movie' ? durationFrom(value) : undefined,
  };
}
