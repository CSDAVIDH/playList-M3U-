import type { Channel } from '../../modules/catalog/parseM3U';
import type { JsonChannel } from '../../modules/catalog/jsonChannel';

export type ChannelAlternative = { id: string; url: string; sourceIds: string[] };
export type CatalogChannel = Channel & { id: string; countries: string[]; categories: string[]; sourceIds: string[]; alternatives: ChannelAlternative[]; localChannel?: JsonChannel; managedSource?: { id: string; name: string }; individualId?: string; directPlayback?: boolean; seedId?: string };
export type SourceImportState = { status: 'ok' | 'error'; checkedAt: string; updatedAt?: string; count: number; error?: string };
