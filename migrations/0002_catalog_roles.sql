DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN
    ('m3ua_db_owner','m3ua_catalog_admin','m3ua_public_read','m3ua_internal_jobs')) THEN
    RAISE EXCEPTION 'Ya existe un rol de la fase 5; no se modifica' USING ERRCODE = '42710';
  END IF;
END $$;

CREATE ROLE m3ua_db_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE m3ua_catalog_admin NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE m3ua_public_read NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE m3ua_internal_jobs NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

GRANT USAGE ON SCHEMA public TO m3ua_catalog_admin,m3ua_public_read,m3ua_internal_jobs;
GRANT USAGE,CREATE ON SCHEMA public TO m3ua_db_owner;

DO $$
DECLARE table_name text; function_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'sources','source_snapshots','historical_batches','source_entries','stations',
    'station_country_tags','station_categories','station_identifiers','station_sources',
    'provenance_claims','entry_station_links','stream_urls','url_fingerprints',
    'station_streams','station_stream_changes','station_stream_provenance',
    'authorization_assessments','audit_runs','audit_work_items','audit_results',
    'playback_attempts','playback_observations','work_outbox','station_status_events',
    'imports','import_attempts','import_records','reconciliation_conflicts',
    'catalog_revisions','admin_events','schema_migrations'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I OWNER TO m3ua_db_owner',table_name);
  END LOOP;
  FOREACH function_name IN ARRAY ARRAY[
    'lock_station_streams','check_station_primary','check_source_legacy_key',
    'check_stream_url_identity','check_station_identifier','require_confirmed_entry',
    'protect_confirmed_entry','reject_history_mutation'
  ] LOOP
    EXECUTE format('ALTER FUNCTION public.%I() OWNER TO m3ua_db_owner',function_name);
    EXECUTE format('REVOKE ALL ON FUNCTION public.%I() FROM PUBLIC',function_name);
  END LOOP;
END $$;

ALTER FUNCTION public.lock_station_streams() SECURITY DEFINER;
ALTER FUNCTION public.lock_station_streams() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.require_confirmed_entry() SECURITY DEFINER;
ALTER FUNCTION public.require_confirmed_entry() SET search_path = pg_catalog, public, pg_temp;

CREATE VIEW public.public_stations WITH (security_barrier=true) AS
SELECT id,kind,name,country,category,logo_url,language,group_name,epg_id,
       geography_key,sort_prefix,sort_key,
       CASE WHEN status='active' AND status_valid_until <= statement_timestamp()
            THEN 'pending' ELSE status END AS status
FROM public.stations WHERE enabled;
CREATE VIEW public.public_streams WITH (security_barrier=true) AS
SELECT ss.station_id,ss.stream_url_id,ss.preference_order,ss.is_primary,u.original_url
FROM public.station_streams ss
JOIN public.stations s ON s.id=ss.station_id
JOIN public.stream_urls u ON u.id=ss.stream_url_id
WHERE s.enabled AND ss.enabled;
CREATE VIEW public.public_sources WITH (security_barrier=true) AS
SELECT id,legacy_key,name,content_scope,enabled FROM public.sources;
CREATE VIEW public.public_station_sources WITH (security_barrier=true) AS
SELECT ss.station_id,ss.source_id
FROM public.station_sources ss JOIN public.stations s ON s.id=ss.station_id
WHERE s.enabled;
ALTER VIEW public.public_stations OWNER TO m3ua_db_owner;
ALTER VIEW public.public_streams OWNER TO m3ua_db_owner;
ALTER VIEW public.public_sources OWNER TO m3ua_db_owner;
ALTER VIEW public.public_station_sources OWNER TO m3ua_db_owner;
GRANT SELECT ON public.public_stations,public.public_streams,public.public_sources,
  public.public_station_sources,public.catalog_revisions TO m3ua_public_read;

GRANT SELECT ON public.sources,public.source_snapshots,public.historical_batches,public.source_entries,
  public.stations,public.station_country_tags,public.station_categories,public.station_identifiers,
  public.station_sources,public.provenance_claims,public.entry_station_links,public.stream_urls,
  public.url_fingerprints,public.station_streams,public.station_stream_changes,public.station_stream_provenance,
  public.authorization_assessments,public.audit_runs,public.audit_work_items,public.audit_results,
  public.playback_attempts,public.playback_observations,public.work_outbox,public.station_status_events,
  public.imports,public.import_attempts,public.import_records,public.reconciliation_conflicts,
  public.catalog_revisions,public.admin_events TO m3ua_catalog_admin,m3ua_internal_jobs;

GRANT INSERT (id,kind,name,name_search,sort_key,sort_prefix,country,category,logo_url,language,
  group_name,epg_id,enabled,geography_key,geography_version,metadata,created_at,updated_at)
  ON public.stations TO m3ua_catalog_admin,m3ua_internal_jobs;
GRANT UPDATE (name,name_search,sort_key,sort_prefix,country,category,logo_url,language,group_name,
  epg_id,enabled,geography_key,geography_version,metadata,updated_at)
  ON public.stations TO m3ua_catalog_admin;
GRANT INSERT ON public.sources,public.stream_urls,public.station_country_tags,public.station_categories,
  public.station_identifiers,public.station_sources,public.entry_station_links,public.provenance_claims,
  public.station_streams,public.station_stream_provenance,public.station_stream_changes,public.admin_events
  TO m3ua_catalog_admin;
GRANT UPDATE (name,origin_url,format,content_scope,enabled,config,metadata,updated_at)
  ON public.sources TO m3ua_catalog_admin;
GRANT UPDATE (preference_order,is_primary,enabled,updated_at)
  ON public.station_streams TO m3ua_catalog_admin;
GRANT INSERT ON public.authorization_assessments TO m3ua_catalog_admin;

GRANT INSERT ON public.sources,public.source_snapshots,public.historical_batches,public.source_entries,
  public.stream_urls,public.url_fingerprints,public.station_country_tags,public.station_categories,
  public.station_identifiers,public.station_sources,public.entry_station_links,public.provenance_claims,
  public.station_streams,public.station_stream_provenance,public.imports,public.import_attempts,
  public.import_records,public.reconciliation_conflicts,public.audit_runs,public.audit_work_items,
  public.audit_results,public.playback_attempts,public.playback_observations,public.work_outbox
  TO m3ua_internal_jobs;
GRANT UPDATE (last_queried_at,last_query_status,updated_at) ON public.sources TO m3ua_internal_jobs;
GRANT UPDATE (state,received_count,new_count,updated_count,duplicate_count,conflict_count,pending_count,
  started_at,finished_at,metadata) ON public.imports TO m3ua_internal_jobs;
GRANT UPDATE (finished_at,outcome,error_code,metadata) ON public.import_attempts TO m3ua_internal_jobs;
GRANT UPDATE (outcome,station_id) ON public.import_records TO m3ua_internal_jobs;
GRANT UPDATE (state,attempt_count,next_attempt_at,lease_token,lease_expires_at,last_error_code,updated_at)
  ON public.audit_work_items TO m3ua_internal_jobs;
GRANT UPDATE (delivered_at,attempts) ON public.work_outbox TO m3ua_internal_jobs;
