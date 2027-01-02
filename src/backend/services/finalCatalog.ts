import 'server-only';

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { classifyCountry } from '../../modules/catalog/geography';
import type { FinalList, FinalStation } from '../../shared/types/publicStation';

type FinalRecord = {
  id: string;
  url: string;
  type: 'tv' | 'radio';
  display: Record<'name' | 'country' | 'group' | 'identifier' | 'language' | 'logo', string | null | undefined>;
  metadata_variants?: Partial<Record<'name' | 'country' | 'group_name' | 'identifier', string[]>>;
  source_revisions?: [string, string][];
};

const values = (...items: (string | null | undefined)[]) => [...new Set(items.filter((item): item is string => !!item))];

let cache: { stations: FinalStation[]; version: string } | undefined;

// next.config.js adds these three files to the deployment of the routes that use them.
const files: [FinalList, string][] = [
  ['tv', path.join(process.cwd(), 'data', 'delivery', 'final', 'TV.json')],
  ['tv247', path.join(process.cwd(), 'data', 'delivery', 'final', 'TV_24_7.json')],
  ['radio', path.join(process.cwd(), 'data', 'delivery', 'final', 'RADIO.json')],
];

export function readFinalCatalog(): { stations: FinalStation[]; version: string } {
  if (cache) return cache;
  const stations = files.flatMap(([list, file]) => {
    const records: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(records)) throw new Error(`Lista definitiva inválida: ${path.basename(file)}`);
    return (records as FinalRecord[]).map<FinalStation>(({ id, url, type, display, metadata_variants: variants = {}, source_revisions: revisions = [] }) => ({
      id, list, type, streamUrl: url, name: display.name || '',
      country: display.country || null, language: display.language || null, logo: display.logo || null,
      category: display.group || null, tvgId: display.identifier || null,
      countryCode: classifyCountry({
        countries: values(display.country, ...(variants.country || [])),
        identifiers: values(display.identifier, ...(variants.identifier || [])),
        names: values(display.name, ...(variants.name || [])),
        groups: values(display.group, ...(variants.group_name || [])),
        sources: revisions.map(([source]) => source),
      }),
    }));
  });
  cache = { stations, version: createHash('sha256').update(JSON.stringify(stations)).digest('hex') };
  return cache;
}
