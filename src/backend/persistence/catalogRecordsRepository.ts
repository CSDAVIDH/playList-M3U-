import 'server-only';

import type { Sql } from 'postgres';
import { detectIndividualFormat, parseIndividualRecord } from '../../modules/catalog/individualCatalog';
import type { IndividualRecord } from '../../modules/catalog/individualCatalog';
import { sanitizedPostgresError } from './postgresRepositoryError';

type StationRow = {
  station_id: string;
  payload: unknown;
  name: string;
  country: string | null;
  category: string | null;
  language: string | null;
  logo_url: string | null;
  epg_id: string | null;
  enabled: boolean;
  status: 'pending' | 'active' | 'inactive';
  status_valid_until: Date | null;
  last_checked_at: Date | null;
  last_successful_check_at: Date | null;
  last_played_at: Date | null;
  consecutive_failures: number;
  consecutive_unreachable_checks: number;
};

type StreamRow = {
  station_id: string;
  original_url: string;
  preference_order: number;
  is_primary: boolean;
  source_keys: string[];
};

export class CatalogRecordsError extends Error {}

export class CatalogRecordsRepository {
  constructor(private readonly sql: Sql) {}

  async listImported(): Promise<IndividualRecord[]> {
    try {
      return await this.sql.begin('isolation level repeatable read read only', async tx => {
        const stations = await tx<StationRow[]>`
          SELECT s.id AS station_id,r.payload,s.name,s.country,s.category,s.language,s.logo_url,s.epg_id,
            s.enabled,s.status,s.status_valid_until,s.last_checked_at,s.last_successful_check_at,s.last_played_at,
            s.consecutive_failures,s.consecutive_unreachable_checks
          FROM import_records r JOIN imports i ON i.id=r.import_id
          JOIN sources catalog_source ON catalog_source.id=i.source_id
          JOIN stations s ON s.id=r.station_id
          WHERE i.state='committed' AND catalog_source.legacy_key IN ('m3ua:original-json:tv','m3ua:original-json:radio')
          ORDER BY s.kind,r.ordinal`;
        const streams = await tx<StreamRow[]>`
          SELECT ss.station_id,u.original_url,ss.preference_order,ss.is_primary,
            COALESCE(array_agg(DISTINCT src.legacy_key) FILTER (WHERE src.legacy_key IS NOT NULL),ARRAY[]::text[]) AS source_keys
          FROM station_streams ss JOIN stream_urls u ON u.id=ss.stream_url_id
          JOIN import_records r ON r.station_id=ss.station_id
          JOIN imports i ON i.id=r.import_id AND i.state='committed'
          JOIN sources catalog_source ON catalog_source.id=i.source_id
          LEFT JOIN station_stream_provenance p ON p.station_id=ss.station_id AND p.stream_url_id=ss.stream_url_id
          LEFT JOIN sources src ON src.id=p.source_id
          WHERE catalog_source.legacy_key IN ('m3ua:original-json:tv','m3ua:original-json:radio')
          GROUP BY ss.station_id,u.original_url,ss.preference_order,ss.is_primary
          ORDER BY ss.station_id,ss.preference_order`;
        const byStation = new Map<string, StreamRow[]>();
        for (const stream of streams) {
          const current = byStation.get(stream.station_id) || [];
          current.push(stream);
          byStation.set(stream.station_id, current);
        }
        return stations.map(station => {
          const record = parseIndividualRecord(station.payload);
          const alternatives = byStation.get(station.station_id) || [];
          const primary = alternatives.find(alternative => alternative.is_primary);
          if (!primary || alternatives.filter(alternative => alternative.is_primary).length !== 1 ||
              alternatives.some(alternative => !alternative.source_keys.length)) {
            throw new CatalogRecordsError('Una estación no tiene direcciones y procedencias completas.');
          }
          const status = station.status === 'active' && (!station.status_valid_until ||
            station.status_valid_until.getTime() <= Date.now()) ? 'pending' : station.status;
          return {
            ...record, name: station.name, country: station.country, category: station.category,
            language: station.language, logo: station.logo_url, epgId: station.epg_id,
            streamUrl: primary.original_url, format: detectIndividualFormat(primary.original_url),
            streamAlternatives: [primary, ...alternatives.filter(item => !item.is_primary)]
              .map(item => ({ url: item.original_url, sourceIds: item.source_keys })),
            enabled: station.enabled, status,
            lastChecked: station.last_checked_at?.toISOString() || null,
            lastSuccessfulCheck: station.last_successful_check_at?.toISOString() || null,
            lastPlayedAt: station.last_played_at?.toISOString() || null,
            consecutiveFailures: station.consecutive_failures,
            consecutiveUnreachableChecks: station.consecutive_unreachable_checks,
          };
        });
      });
    } catch (error) {
      const message = sanitizedPostgresError(error);
      if (message) throw new CatalogRecordsError(message);
      throw error;
    }
  }
}
