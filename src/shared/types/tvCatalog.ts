export type CatalogChannel = {
  id: string;
  name: string;
  url: string;
  tvgId?: string;
  tvgLogo?: string;
  language?: string;
  groupTitle?: string;
  countries: string[];
  categories: string[];
  countryCode: string | null;
};
