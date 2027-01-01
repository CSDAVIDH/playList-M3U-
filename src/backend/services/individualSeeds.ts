import 'server-only';

import liveTvSeed from '../../../data/live-tv.json';
import moviesSeed from '../../../data/movies.json';
import seriesSeed from '../../../data/series.json';
import radioSeed from '../../../data/radio.json';
import { readIndividualFile } from '../../modules/catalog/individualCatalog';
import type { IndividualRecord } from '../../modules/catalog/individualCatalog';
import type { PublicStation } from '../../shared/types/publicStation';
import { isPublicUrl } from './publicUrl';

const seeds = [liveTvSeed, moviesSeed, seriesSeed, radioSeed];

export function initialIndividuals(): IndividualRecord[] {
  return seeds.flatMap(seed => readIndividualFile(JSON.stringify(seed), true).records);
}

export function privateIndividuals(): IndividualRecord[] {
  return seeds.flatMap(seed => readIndividualFile(JSON.stringify(seed)).records);
}

export function publicIndividuals(): PublicStation[] {
  return initialIndividuals().filter(record =>
    record.enabled && (record.type === 'live_tv' || record.type === 'radio') && isPublicUrl(record.streamUrl),
  ).map(record => ({
    name: record.name, type: record.type === 'live_tv' ? 'tv' : 'radio',
    country: record.country, category: record.category, language: record.language,
    logo: record.logo && isPublicUrl(record.logo) ? record.logo : null,
    streamUrl: record.streamUrl,
  }));
}
