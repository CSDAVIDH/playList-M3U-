export type PublicStation = {
  name: string;
  type: 'tv' | 'radio';
  country: string | null;
  language: string | null;
  logo: string | null;
  category: string | null;
  streamUrl: string;
};
