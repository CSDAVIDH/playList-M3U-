import type { Channel } from '../modules/catalog/parseM3U';
import { playbackType } from './playbackFormat';

export type VodKind = 'movie' | 'episode' | 'series' | 'other';
export type VodFormat = 'hls' | 'mp4' | 'webm' | 'mov' | 'other';
export type VodEntry = {
  id: string;
  title: string;
  kind: VodKind;
  format: VodFormat;
  category: string;
  categories: string[];
  source: string;
  sources?: string[];
  hasPoster: boolean;
  description?: string;
  year?: number;
  durationSeconds?: number;
  language?: string;
  seriesName?: string;
  season?: number;
  episode?: number;
  localSource?: { id: string; logo: string | null };
};
export type PrivateVodEntry = VodEntry & { url: string; poster?: string; m3uMetadata?: NonNullable<Channel['m3uMetadata']>[] };
export type VodGroup = { key: string; title: string; items: VodEntry[]; isSeries: boolean };

export function isInformationalVod(item: Pick<VodEntry, 'kind'> & Partial<Pick<VodEntry, 'source' | 'sources'>>): boolean {
  const originalSources = item.sources?.length ? item.sources : item.source ? [item.source] : [];
  return item.kind === 'movie' || item.kind === 'series' || item.kind === 'episode' ||
    originalSources.some(source => source === 'Cinema.m3u' || source === 'RaiserYT');
}

export function visibleOriginalVod(item: VodEntry, disabledViews: string[]): boolean {
  const destination = item.kind === 'movie' ? 'movies' : item.kind === 'episode' || item.kind === 'series' ? 'series' : null;
  if (!destination) return true;
  return (item.sources?.length ? item.sources : [item.source]).some(source => !disabledViews.includes(`${source}:${destination}`));
}

export const vodCategories = ['Acción', 'Aventura', 'Animación', 'Anime', 'Dibujos animados', 'Ciencia ficción', 'Comedia', 'Documentales', 'Drama', 'Fantasía', 'Terror', 'Romance', 'Suspense', 'Infantil', 'Sin clasificar'];

const genres: Record<string, string[]> = {
  acao: ['Acción'], accion: ['Acción'], action: ['Acción'],
  aventura: ['Aventura'], adventure: ['Aventura'],
  animacao: ['Animación'], animacion: ['Animación'], animation: ['Animación'],
  'ficcao cientifica': ['Ciencia ficción'], 'ciencia ficcion': ['Ciencia ficción'], 'science fiction': ['Ciencia ficción'],
  comedia: ['Comedia'], comedy: ['Comedia'], 'comedia romantica': ['Comedia', 'Romance'], 'romantic comedy': ['Comedia', 'Romance'],
  documentarios: ['Documentales'], documentario: ['Documentales'], documentales: ['Documentales'], documentary: ['Documentales'],
  drama: ['Drama'], fantasia: ['Fantasía'], fantasy: ['Fantasía'],
  terror: ['Terror'], horror: ['Terror'], romance: ['Romance'],
  suspense: ['Suspense'], thriller: ['Suspense'],
  infantil: ['Infantil'], kids: ['Infantil'],
};

function normalized(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
}

function durationSeconds(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const iso = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(value.trim());
  if (iso) {
    const seconds = Number(iso[1] || 0) * 3600 + Number(iso[2] || 0) * 60 + Number(iso[3] || 0);
    return seconds > 0 && seconds <= 36_000 ? seconds : undefined;
  }
  if (/^\d+$/.test(value.trim())) {
    const seconds = Number(value);
    return seconds > 0 && seconds <= 36_000 ? seconds : undefined;
  }
  return undefined;
}

export function classifyVod(channel: Channel, id: string, source = 'Cinema.m3u'): PrivateVodEntry | null {
  const group = normalized(channel.groupTitle || '');
  if (['canais', 'canales', 'tv', 'television', 'live'].includes(group)) return null;
  const seasonGroup = source === 'RaiserYT' ? channel.groupTitle?.trim().match(/^(.+?)\s+temporada\s+(\d{1,2})$/i) : undefined;
  const isSeries = ['seriado', 'series', 'serie'].includes(group) || !!seasonGroup;
  const isMovie = ['filmes', 'filme', 'peliculas', 'pelicula', 'movies', 'movie'].includes(group)
    || (source === 'RaiserYT' && /^filmes(?:\s|$)/.test(group));
  const title = channel.tvgName?.trim() || channel.name;
  const sensitive = /https?:\/\/|(?:token|pass(?:word)?|auth(?:orization)?|signature|secret|api[_-]?key|jwt)=/i;
  if ((!channel.tvgName && title === 'Sin nombre') || sensitive.test(title)) return null;
  const seriesName = isSeries ? seasonGroup?.[1].trim() || channel.subGroup?.trim() || undefined : undefined;
  if (seriesName && sensitive.test(seriesName)) return null;
  const attributes = channel.m3uMetadata?.attributes;
  const rawDescription = attributes?.description || attributes?.['tvg-description'] || attributes?.plot;
  const description = rawDescription?.trim();
  const poster = channel.tvgLogo || attributes?.poster || attributes?.cover;
  const match = title.match(/\bT(\d{1,2})\s*\|\s*EP(\d{1,3})\b/i)
    || title.match(/\bS(\d{1,2})\s*E(\d{1,3})\b/i)
    || title.match(/\b(\d{1,2})x(\d{1,3})\b/i);
  const episode = seasonGroup ? title.match(/^(?:epis[oó]dio|episodio|episode)\s*(\d{1,3})\b/i) : undefined;
  const rawYear = attributes?.year || attributes?.['release-year'];
  const year = rawYear && /^(?:18|19|20)\d{2}$/.test(rawYear) ? Number(rawYear) : undefined;
  const duration = durationSeconds(attributes?.['duration-seconds'] || attributes?.duration || attributes?.['tvg-duration']);
  const pathname = new URL(channel.url).pathname.toLowerCase();
  const inferred = playbackType({ url: channel.url });
  const format: VodFormat = inferred === 'hls' ? 'hls' : pathname.endsWith('.webm') ? 'webm'
    : pathname.endsWith('.mov') ? 'mov' : /\.(mp4|m4v)$/.test(pathname) ? 'mp4' : 'other';
  const subgroup = channel.subGroup?.trim();
  const categoryGroup = channel.groupTitle?.trim();
  const categories = isSeries ? [] : Array.from(new Set([
    ...(isMovie && subgroup && !sensitive.test(subgroup) ? genres[normalized(subgroup)] || [subgroup] : []),
    ...(genres[group] || (!isMovie && categoryGroup && !sensitive.test(categoryGroup) ? [categoryGroup] : [])),
  ]));
  if (!categories.length) categories.push('Sin clasificar');
  return {
    id, title, kind: isSeries ? match || episode ? 'episode' : 'series' : isMovie ? 'movie' : 'other',
    format, category: categories[0], categories,
    source,
    sources: [source],
    hasPoster: !!poster,
    description: description && description.length <= 1000 && !sensitive.test(description) ? description : undefined,
    seriesName,
    year,
    durationSeconds: duration,
    season: isSeries ? match ? Number(match[1]) : seasonGroup ? Number(seasonGroup[2]) : undefined : undefined,
    episode: isSeries ? match ? Number(match[2]) : episode ? Number(episode[1]) : undefined : undefined,
    url: channel.url,
    poster,
    m3uMetadata: channel.m3uMetadata ? [channel.m3uMetadata] : undefined,
  };
}

export function groupVodItems(items: VodEntry[]): VodGroup[] {
  const grouped = new Map<string, VodGroup>();
  for (const item of items) {
    const isSeries = item.kind === 'episode' || item.kind === 'series';
    const key = isSeries && item.seriesName ? `series:${item.seriesName}` : `item:${item.id}`;
    const group = grouped.get(key);
    if (group) group.items.push(item);
    else grouped.set(key, { key, title: item.seriesName || item.title, items: [item], isSeries });
  }
  return Array.from(grouped.values()).sort((a, b) => a.title.localeCompare(b.title, 'es'));
}

export function groupVodSeasons(group: VodGroup): { season: number | null; items: VodEntry[] }[] {
  const bySeason = new Map<number | null, VodEntry[]>();
  for (const item of group.items) {
    const season = item.season ?? null;
    const list = bySeason.get(season) || [];
    list.push(item);
    bySeason.set(season, list);
  }
  return Array.from(bySeason.entries()).sort(([a], [b]) => (a ?? Infinity) - (b ?? Infinity))
    .map(([season, list]) => ({
      season,
      items: list.sort((a, b) => (a.episode ?? Infinity) - (b.episode ?? Infinity) || a.title.localeCompare(b.title, 'es')),
    }));
}
