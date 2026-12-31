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
