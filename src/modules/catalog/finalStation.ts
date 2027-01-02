import type { CatalogChannel } from '../../shared/types/tvCatalog';
import type { FinalStation } from '../../shared/types/publicStation';

export function finalChannel(station: FinalStation): CatalogChannel {
  return {
    id: station.id, name: station.name, url: station.streamUrl, tvgId: station.tvgId || undefined,
    tvgLogo: station.logo || undefined, language: station.language || undefined, groupTitle: station.category || undefined,
    countries: station.country ? station.country.split(/[,;]/).map(value => value.trim()).filter(Boolean) : [],
    categories: station.category ? [station.category] : [], countryCode: station.countryCode,
  };
}
