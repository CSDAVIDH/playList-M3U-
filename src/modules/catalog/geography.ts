import { isoCountries } from '../tv/tvCountries';
import { stationCountries } from './stationCountries';

export type GeographicEvidence = {
  countries: string[];
  identifiers: string[];
  names: string[];
  groups: string[];
  sources: string[];
};

const normalize = (value: string) => value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

const aliases = new Map<string, string>();
for (const locale of ['es', 'pt', 'en']) {
  const names = new Intl.DisplayNames([locale], { type: 'region' });
  for (const code of isoCountries) {
    const name = names.of(code);
    if (name && name !== code) aliases.set(normalize(name), code);
  }
}
// In Spanish lists "Granada" is the city, never a Grenada country label.
aliases.delete('granada');
for (const [alias, code] of Object.entries({
  usa: 'US', eua: 'US', 'reino unido': 'GB', uk: 'GB', catar: 'QA', chequia: 'CZ', 'republica tcheca': 'CZ', 'republica checa': 'CZ',
  ira: 'IR', holanda: 'NL', macau: 'MO', 'corea del sur': 'KR', palestina: 'PS', turquia: 'TR', bielorrusia: 'BY',
})) aliases.set(alias, code);

// TDTChannels writes the country at the end of the name, optionally followed by language and variant tags.
const trailingTags = /( (en|es|fr|de|it|pt|ar|ro|nl|pl|cat|hd|sd|geo))+$/;

const regionalGroups = /^(radio_)?(andalucia|aragon|c\. valenciana|c\. de madrid|c\. foral de navarra|canarias|cantabria|castilla-la mancha|castilla y leon|cataluna|ceuta|extremadura|galicia|illes balears|la rioja|melilla|pais vasco|p\. de asturias|r\. de murcia)$/;

function unique(codes: (string | undefined)[]): string | null {
  const found = new Set(codes.filter((code): code is string => !!code));
  return found.size === 1 ? [...found][0] : null;
}

function isoCode(value: string): string | undefined {
  const upper = value.trim().toUpperCase();
  const code = upper === 'UK' ? 'GB' : upper;
  return isoCountries.has(code) ? code : aliases.get(normalize(value));
}

// Upper case suffixes such as ".TV" or ".Radio" are TDTChannels markers, not country codes.
const identifierCountry = (identifier: string) => {
  const suffix = identifier.match(/\.([a-z]{2})(@[^.]*)?$/)?.[1];
  return suffix ? isoCode(suffix) : undefined;
};

// A label is a complete "| Country" or "- Country" segment, or a "Country:" group prefix.
const labelledCountries = (value: string) => {
  const text = normalize(value);
  const segments = text.split(/\||~| - /);
  const prefix = text.match(/^([^:|]+):/)?.[1];
  return [...(segments.length > 1 ? segments : []), ...(prefix ? [prefix] : []), text.match(/^radios da (espanha)$/)?.[1]]
    .map(segment => segment && aliases.get(segment.trim()));
};

function registeredCountry(name: string): string | undefined {
  const text = normalize(name);
  return Object.entries(stationCountries).find(([, patterns]) => patterns.some(pattern => pattern.test(text)))?.[0];
}

function trailingCountry(name: string): string | undefined {
  const words = normalize(name).replace(trailingTags, '').split(' ');
  for (let size = Math.min(4, words.length - 1); size > 0; size--) {
    const code = aliases.get(words.slice(-size).join(' '));
    if (code) return code;
  }
}

export function classifyCountry({ countries, identifiers, names, groups, sources }: GeographicEvidence): string | null {
  const [name = ''] = names;
  return unique(countries.map(isoCode))
    || unique(identifiers.map(identifierCountry))
    || unique(names.flatMap(labelledCountries))
    || unique(groups.flatMap(labelledCountries))
    || registeredCountry(name)
    || (groups.some(group => regionalGroups.test(normalize(group))) ? 'ES' : null)
    || (sources.some(source => source.startsWith('tdt-')) ? trailingCountry(name) || null : null);
}
