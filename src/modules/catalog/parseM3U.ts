export type Channel = {
  name: string;
  url: string;
  tvgLogo?: string;
  groupTitle?: string;
  tvgName?: string;
  tvgId?: string;
  language?: string;
  subGroup?: string;
  countries?: string[];
  countryTags?: string[];
  categories?: string[];
  sourceIds?: string[];
  m3uMetadata?: { displayName: string; attributes: Record<string, string> };
};

export function parseM3U(content: string, defaultCountry?: string, preserveMetadata = false): Channel[] {
  const lines = content.split(/\r?\n/);
  const channels: Channel[] = [];
  let info: string | undefined;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith('#EXTINF')) {
      info = line;
    } else if (info && line && !line.startsWith('#')) {
      let url: URL;
      try {
        url = new URL(line);
      } catch {
        info = undefined;
        continue;
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        info = undefined;
        continue;
      }
      const separator = info.search(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/);
      const name = (separator >= 0 ? info.slice(separator + 1).trim() : '') || 'Sin nombre';
      const attribute = (key: string) => info?.match(new RegExp(`${key}="([^"]*)"`, 'i'))?.[1];
      const groupTitle = attribute('group-title');
      const tvgId = attribute('tvg-id');
      const countryTags = attribute('tvg-country')?.split(/[;,]/).map(value => value.trim()).filter(Boolean);
      const groupCountry = groupTitle?.match(/^(Brasil|Brazil|España|Spain)\s*:/i)?.[1];
      const country = attribute('tvg-country')?.split(/[;,]/)[0]?.trim().toUpperCase()
        || tvgId?.match(/\.([a-z]{2})(?:@|$)/i)?.[1]?.toUpperCase()
        || (groupCountry ? /brasil|brazil/i.test(groupCountry) ? 'BR' : 'ES' : undefined)
        || defaultCountry;
      const countries = [country, defaultCountry].filter((value): value is string => !!value);
      channels.push({
        name, url: line, tvgLogo: attribute('tvg-logo'), groupTitle,
        tvgName: attribute('tvg-name'), tvgId, language: attribute('tvg-language'), subGroup: attribute('pltv-subgroup'),
        countries: Array.from(new Set(countries)),
        ...(!preserveMetadata && countryTags?.length ? { countryTags } : {}),
        categories: groupTitle ? groupTitle.split(';').map(value => value.trim()).filter(Boolean) : [],
        ...(preserveMetadata ? {
          m3uMetadata: {
            displayName: name,
            attributes: Object.fromEntries(Array.from(info.matchAll(/([\w-]+)="([^"]*)"/g), match => [match[1].toLowerCase(), match[2]])),
          },
        } : {}),
      });
      info = undefined;
    }
  }

  return channels;
}