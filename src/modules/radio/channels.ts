import { sourceTvChannels } from '../catalog/contentSources';
import type { ContentSource } from '../catalog/contentSources';
import { individualLiveChannels } from '../catalog/individualCatalog';
import type { IndividualRecord } from '../catalog/individualCatalog';

export function radioChannels(sources: ContentSource[], records: IndividualRecord[]) {
  const source = sourceTvChannels(sources, 'radio');
  const individual = individualLiveChannels(records, 'radio');
  return {
    channels: [...source.channels, ...individual.channels].map(channel => ({ ...channel, directPlayback: true })),
    availability: { ...source.availability, ...individual.availability },
  };
}
