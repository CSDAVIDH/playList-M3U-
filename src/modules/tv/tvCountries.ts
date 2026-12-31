import type { Channel } from '../catalog/parseM3U';

export const VARIED = '__varied__';

// ISO 3166-1 alpha-2, including territories.
const isoCountries = new Set(`AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW`.split(' '));
const names = new Intl.DisplayNames(['es'], { type: 'region' });
const international = /^(international|internacional|worldwide|global|mundo)(?:\s*:.*)?$/i;

export function countryGroup(channel: Pick<Channel, 'countries' | 'countryTags' | 'categories' | 'groupTitle'>): string {
  const codes = new Set([...(channel.countries || []), ...(channel.countryTags || [])]
    .map(value => value.trim().toUpperCase())
    .filter(Boolean)
    .map(value => value === 'UK' ? 'GB' : value));
  if ([channel.groupTitle, ...(channel.categories || [])].some(value => value && international.test(value.trim()))) return VARIED;
  if (codes.size !== 1) return VARIED;
  const code = [...codes][0];
  return isoCountries.has(code) ? code : VARIED;
}

export function countryName(code: string): string {
  return names.of(code) || code;
}

export function countryFlag(code: string): string {
  return String.fromCodePoint(...[...code].map(letter => 127397 + letter.charCodeAt(0)));
}
