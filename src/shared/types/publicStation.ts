export type PublicStation = {
  name: string;
  type: 'tv' | 'radio';
  country: string | null;
  language: string | null;
  logo: string | null;
  category: string | null;
  streamUrl: string;
};

export type FinalList = 'tv' | 'tv247' | 'radio';
export type FinalStation = PublicStation & { id: string; list: FinalList; tvgId: string | null; countryCode: string | null };
