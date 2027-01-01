CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE sources (
  id uuid PRIMARY KEY, legacy_key text, name text, origin_url text,
  format text CHECK (format IN ('m3u','json','manual','other')),
  content_scope text CHECK (content_scope IN ('tv','radio','mixed')),
  enabled boolean, last_queried_at timestamptz,
  last_query_status text CHECK (last_query_status IN ('success','failure','partial')),
  config jsonb CHECK (config IS NULL OR jsonb_typeof(config) = 'object'),
  metadata jsonb CHECK (metadata IS NULL OR jsonb_typeof(metadata) = 'object'),
  created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL
);
CREATE INDEX sources_legacy_digest ON sources (digest(legacy_key, 'sha256')) WHERE legacy_key IS NOT NULL;

CREATE TABLE source_snapshots (
  id uuid PRIMARY KEY, source_id uuid NOT NULL REFERENCES sources,
  captured_at timestamptz NOT NULL, content_hash bytea, hash_algorithm text,
  content_artifact_ref text, parser_version text NOT NULL,
  entry_count integer NOT NULL CHECK (entry_count >= 0),
  metadata jsonb CHECK (metadata IS NULL OR jsonb_typeof(metadata) = 'object'),
  created_at timestamptz NOT NULL, UNIQUE (id, source_id),
  CHECK ((content_hash IS NULL) = (hash_algorithm IS NULL))
);
CREATE TABLE historical_batches (
  id uuid PRIMARY KEY, artifact_ref text NOT NULL, artifact_digest bytea, digest_algorithm text,
  observed_at timestamptz, imported_at timestamptz NOT NULL,
  completeness text NOT NULL CHECK (completeness IN ('partial','complete')),
  metadata jsonb CHECK (metadata IS NULL OR jsonb_typeof(metadata) = 'object'),
  CHECK ((artifact_digest IS NULL) = (digest_algorithm IS NULL))
);
CREATE TABLE stations (
  id uuid PRIMARY KEY, kind text NOT NULL CHECK (kind IN ('tv','radio')), name text NOT NULL,
  name_search text NOT NULL, sort_key bytea NOT NULL, sort_prefix bytea NOT NULL,
  country text, category text, logo_url text, language text, group_name text, epg_id text,
  enabled boolean NOT NULL, status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','inactive')),
  status_at timestamptz, status_valid_until timestamptz,
  geography_key text NOT NULL, geography_version text NOT NULL,
  last_checked_at timestamptz, last_successful_check_at timestamptz, last_played_at timestamptz,
  consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  consecutive_unreachable_checks integer NOT NULL DEFAULT 0 CHECK (consecutive_unreachable_checks >= 0),
  metadata jsonb CHECK (metadata IS NULL OR jsonb_typeof(metadata) = 'object'),
  created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL,
  CHECK (status <> 'active' OR status_valid_until IS NOT NULL),
  CHECK (sort_prefix = substring(sort_key FROM 1 FOR 256))
);
CREATE INDEX stations_paging ON stations (kind,enabled,sort_prefix,id);
CREATE INDEX stations_geography_filter ON stations (kind,enabled,geography_key,status,sort_prefix,id);
CREATE INDEX stations_status_filter ON stations (kind,enabled,status,sort_prefix,id);
CREATE INDEX stations_name_search ON stations USING gin (name_search gin_trgm_ops);

CREATE TABLE station_country_tags (
  id uuid PRIMARY KEY, station_id uuid NOT NULL REFERENCES stations, tag_original text NOT NULL,
  normalized_code text, created_at timestamptz NOT NULL
);
CREATE INDEX station_country_tags_station ON station_country_tags (station_id);
CREATE TABLE station_categories (
  id uuid PRIMARY KEY, station_id uuid NOT NULL REFERENCES stations, category text NOT NULL,
  category_digest bytea NOT NULL, created_at timestamptz NOT NULL
);
CREATE INDEX station_categories_lookup ON station_categories (category_digest,station_id);
CREATE TABLE station_identifiers (
  id uuid PRIMARY KEY, station_id uuid NOT NULL REFERENCES stations, namespace text NOT NULL,
  identifier text NOT NULL, identifier_digest bytea NOT NULL,
  identity_kind text NOT NULL CHECK (identity_kind IN ('legacy_id','tvg_id','external_id','api_id')),
  verified boolean NOT NULL, created_at timestamptz NOT NULL
);
CREATE INDEX station_identifiers_lookup ON station_identifiers (identifier_digest);
CREATE TABLE stream_urls (
  id uuid PRIMARY KEY, original_url text NOT NULL, normalized_url text NOT NULL,
  normalization_version text NOT NULL, normalized_digest bytea NOT NULL, protocol text NOT NULL,
  identified_format text, last_checked_at timestamptz, last_technical_success boolean,
  last_http_status smallint CHECK (last_http_status BETWEEN 100 AND 599), last_error_code text,
  technical_metadata jsonb CHECK (technical_metadata IS NULL OR jsonb_typeof(technical_metadata) = 'object'),
  created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL
);
CREATE INDEX stream_urls_candidates ON stream_urls (normalization_version,normalized_digest);
CREATE TABLE url_fingerprints (
  id uuid PRIMARY KEY, digest bytea NOT NULL, algorithm text, normalization_version text,
  namespace text NOT NULL, stream_url_id uuid REFERENCES stream_urls,
  historical_batch_id uuid REFERENCES historical_batches, created_at timestamptz NOT NULL,
  UNIQUE (id,stream_url_id)
);
CREATE INDEX url_fingerprints_candidates ON url_fingerprints (digest);
CREATE TABLE source_entries (
  id uuid PRIMARY KEY, source_id uuid NOT NULL REFERENCES sources, snapshot_id uuid,
  historical_batch_id uuid REFERENCES historical_batches, ordinal integer NOT NULL CHECK (ordinal >= 0),
  original_id text, original_name text, original_url text, stream_url_id uuid REFERENCES stream_urls,
  url_fingerprint_id uuid REFERENCES url_fingerprints, tvg_id text, group_name text,
  country_original text, logo_url text,
  content_type text NOT NULL CHECK (content_type IN ('tv','radio','pending','unsupported')),
  classifier_version text, classification_reason text,
  original_metadata jsonb CHECK (original_metadata IS NULL OR jsonb_typeof(original_metadata) = 'object'),
  created_at timestamptz NOT NULL, UNIQUE (id,source_id),
  FOREIGN KEY (snapshot_id,source_id) REFERENCES source_snapshots (id,source_id),
  FOREIGN KEY (url_fingerprint_id,stream_url_id) REFERENCES url_fingerprints (id,stream_url_id),
  CHECK ((snapshot_id IS NULL) <> (historical_batch_id IS NULL))
);
CREATE UNIQUE INDEX source_entries_snapshot_ordinal ON source_entries (snapshot_id,ordinal) WHERE snapshot_id IS NOT NULL;
CREATE UNIQUE INDEX source_entries_historical_ordinal ON source_entries (historical_batch_id,source_id,ordinal) WHERE historical_batch_id IS NOT NULL;
CREATE INDEX source_entries_source ON source_entries (source_id,snapshot_id,ordinal);
CREATE TABLE entry_station_links (
  entry_id uuid NOT NULL REFERENCES source_entries, station_id uuid NOT NULL REFERENCES stations,
  method text NOT NULL CHECK (method IN ('exact_url','scoped_id','manual','legacy')),
  decision text NOT NULL CHECK (decision IN ('confirmed','review')), decided_at timestamptz, decided_by text,
  metadata jsonb CHECK (metadata IS NULL OR jsonb_typeof(metadata) = 'object'),
  PRIMARY KEY (entry_id,station_id)
);
CREATE TABLE station_sources (
  station_id uuid NOT NULL REFERENCES stations, source_id uuid NOT NULL REFERENCES sources,
  first_observed_at timestamptz, last_observed_at timestamptz, created_at timestamptz NOT NULL,
  PRIMARY KEY (station_id,source_id)
);
CREATE INDEX station_sources_source ON station_sources (source_id,station_id);
CREATE TABLE station_streams (
  station_id uuid NOT NULL REFERENCES stations, stream_url_id uuid NOT NULL REFERENCES stream_urls,
  preference_order integer NOT NULL CHECK (preference_order >= 0), is_primary boolean NOT NULL,
  enabled boolean NOT NULL, created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL,
  PRIMARY KEY (station_id,stream_url_id),
  UNIQUE (station_id,preference_order) DEFERRABLE INITIALLY IMMEDIATE
);
CREATE UNIQUE INDEX station_streams_one_primary ON station_streams (station_id) WHERE is_primary;
CREATE INDEX station_streams_url ON station_streams (stream_url_id);

CREATE FUNCTION lock_station_streams() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE station uuid;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.station_id <> OLD.station_id THEN
    RAISE EXCEPTION 'No se puede reasignar una asociación de estación' USING ERRCODE = '23514';
  END IF;
  station := CASE WHEN TG_OP = 'DELETE' THEN OLD.station_id ELSE NEW.station_id END;
  UPDATE stations SET id = id WHERE id = station;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER station_streams_lock BEFORE INSERT OR UPDATE OR DELETE ON station_streams
FOR EACH ROW EXECUTE FUNCTION lock_station_streams();
CREATE FUNCTION check_station_primary() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE station uuid; total bigint; primaries bigint;
BEGIN
  station := CASE WHEN TG_OP = 'DELETE' THEN OLD.station_id ELSE NEW.station_id END;
  SELECT count(*), count(*) FILTER (WHERE is_primary) INTO total, primaries FROM station_streams WHERE station_id = station;
  IF total > 0 AND primaries <> 1 THEN
    RAISE EXCEPTION 'La estación necesita exactamente una URL principal' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER station_streams_require_primary AFTER INSERT OR UPDATE OR DELETE ON station_streams
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_station_primary();

CREATE TABLE imports (
  id uuid PRIMARY KEY, source_id uuid NOT NULL REFERENCES sources, snapshot_id uuid,
  idempotency_key uuid NOT NULL, parser_version text NOT NULL,
  state text NOT NULL CHECK (state IN ('staging','ready','committed','failed','cancelled')),
  received_count bigint NOT NULL DEFAULT 0 CHECK (received_count >= 0),
  new_count bigint NOT NULL DEFAULT 0 CHECK (new_count >= 0),
  updated_count bigint NOT NULL DEFAULT 0 CHECK (updated_count >= 0),
  duplicate_count bigint NOT NULL DEFAULT 0 CHECK (duplicate_count >= 0),
  conflict_count bigint NOT NULL DEFAULT 0 CHECK (conflict_count >= 0),
  pending_count bigint NOT NULL DEFAULT 0 CHECK (pending_count >= 0),
  started_at timestamptz, finished_at timestamptz, created_at timestamptz NOT NULL,
  metadata jsonb CHECK (metadata IS NULL OR jsonb_typeof(metadata) = 'object'),
  UNIQUE (source_id,idempotency_key),
  FOREIGN KEY (snapshot_id,source_id) REFERENCES source_snapshots (id,source_id)
);
CREATE TABLE import_attempts (
  id uuid PRIMARY KEY, import_id uuid NOT NULL REFERENCES imports, attempt_no integer NOT NULL CHECK (attempt_no > 0),
  started_at timestamptz, finished_at timestamptz,
  outcome text NOT NULL CHECK (outcome IN ('running','success','failure','interrupted','not_modified')),
  error_code text, metadata jsonb CHECK (metadata IS NULL OR jsonb_typeof(metadata) = 'object'),
  UNIQUE (import_id,attempt_no)
);
CREATE TABLE import_records (
  id uuid PRIMARY KEY, import_id uuid NOT NULL REFERENCES imports, ordinal bigint NOT NULL CHECK (ordinal >= 0),
  payload jsonb NOT NULL, outcome text NOT NULL CHECK (outcome IN ('staged','accepted','duplicate','conflict','pending','unsupported')),
  station_id uuid REFERENCES stations, created_at timestamptz NOT NULL, UNIQUE (import_id,ordinal)
);
CREATE TABLE provenance_claims (
  id uuid PRIMARY KEY, station_id uuid NOT NULL, source_id uuid NOT NULL, original_id text,
  entry_id uuid, import_record_id uuid REFERENCES import_records, claim_ordinal integer CHECK (claim_ordinal >= 0),
  origin text NOT NULL CHECK (origin IN ('entry','json','manual','historical')),
  observed_at timestamptz, created_at timestamptz NOT NULL,
  FOREIGN KEY (station_id,source_id) REFERENCES station_sources,
  FOREIGN KEY (entry_id,source_id) REFERENCES source_entries (id,source_id),
  FOREIGN KEY (entry_id,station_id) REFERENCES entry_station_links (entry_id,station_id)
);
CREATE UNIQUE INDEX provenance_claims_import_ordinal ON provenance_claims (import_record_id,claim_ordinal)
WHERE import_record_id IS NOT NULL AND claim_ordinal IS NOT NULL;
CREATE TABLE station_stream_provenance (
  id uuid PRIMARY KEY, station_id uuid NOT NULL, stream_url_id uuid NOT NULL, source_id uuid NOT NULL,
  entry_id uuid, import_record_id uuid REFERENCES import_records, original_url text, origin_locator text,
  basis text NOT NULL CHECK (basis IN ('source_entry','declared_alternative','legacy_main_fallback','manual')),
  created_at timestamptz NOT NULL,
  FOREIGN KEY (station_id,stream_url_id) REFERENCES station_streams,
  FOREIGN KEY (station_id,source_id) REFERENCES station_sources,
  FOREIGN KEY (entry_id,source_id) REFERENCES source_entries (id,source_id),
  FOREIGN KEY (entry_id,station_id) REFERENCES entry_station_links (entry_id,station_id)
);
CREATE INDEX station_stream_provenance_source ON station_stream_provenance (source_id,station_id,stream_url_id);

CREATE TABLE authorization_assessments (
  id uuid PRIMARY KEY, station_id uuid NOT NULL REFERENCES stations, stream_url_id uuid,
  coverage text NOT NULL CHECK (coverage IN ('station','stream')),
  decision text NOT NULL CHECK (decision IN ('granted','denied','revoked','unverified')),
  scope text NOT NULL, evidence_ref text, assessed_at timestamptz, valid_from timestamptz,
  valid_until timestamptz, assessor text, created_at timestamptz NOT NULL,
  FOREIGN KEY (station_id,stream_url_id) REFERENCES station_streams,
  UNIQUE (id,station_id,coverage), UNIQUE (id,station_id,stream_url_id),
  CHECK ((coverage = 'station' AND stream_url_id IS NULL) OR (coverage = 'stream' AND stream_url_id IS NOT NULL)),
  CHECK (valid_until IS NULL OR valid_from IS NULL OR valid_until >= valid_from)
);
CREATE TABLE audit_runs (
  id uuid PRIMARY KEY, source_id uuid REFERENCES sources, import_id uuid REFERENCES imports,
  historical_batch_id uuid REFERENCES historical_batches, requested_at timestamptz, started_at timestamptz,
  finished_at timestamptz, state text NOT NULL CHECK (state IN ('queued','running','completed','partial','failed','cancelled')),
  policy_version text, target_count bigint CHECK (target_count >= 0),
  metadata jsonb CHECK (metadata IS NULL OR jsonb_typeof(metadata) = 'object')
);
CREATE TABLE audit_work_items (
  id uuid PRIMARY KEY, run_id uuid NOT NULL REFERENCES audit_runs, fingerprint_id uuid NOT NULL REFERENCES url_fingerprints,
  stream_url_id uuid, state text NOT NULL CHECK (state IN ('queued','leased','retry_wait','done','blocked_missing_url','permanent_failure')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0), next_attempt_at timestamptz,
  lease_token uuid, lease_expires_at timestamptz, last_error_code text,
  created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL,
  UNIQUE (run_id,fingerprint_id), UNIQUE (id,stream_url_id),
  FOREIGN KEY (fingerprint_id,stream_url_id) REFERENCES url_fingerprints (id,stream_url_id)
);
CREATE INDEX audit_work_items_pending ON audit_work_items (state,next_attempt_at) WHERE state IN ('queued','leased','retry_wait');
CREATE TABLE audit_results (
  id uuid PRIMARY KEY, work_item_id uuid NOT NULL REFERENCES audit_work_items, stream_url_id uuid,
  attempt_no integer NOT NULL CHECK (attempt_no > 0), checked_at timestamptz,
  http_status smallint CHECK (http_status BETWEEN 100 AND 599), dns_result text, tls_result text,
  mime_type text, identified_format text,
  connection_result text NOT NULL CHECK (connection_result IN ('not_tested','passed','failed','inconclusive')),
  manifest_result text NOT NULL CHECK (manifest_result IN ('not_tested','passed','failed','inconclusive')),
  segment_result text NOT NULL CHECK (segment_result IN ('not_tested','passed','failed','inconclusive')),
  error_class text, error_code text, evidence_ref text,
  metadata jsonb CHECK (metadata IS NULL OR jsonb_typeof(metadata) = 'object'),
  created_at timestamptz NOT NULL, UNIQUE (work_item_id,attempt_no), UNIQUE (id,stream_url_id),
  FOREIGN KEY (work_item_id,stream_url_id) REFERENCES audit_work_items (id,stream_url_id)
);
CREATE INDEX audit_results_history ON audit_results (work_item_id,attempt_no DESC);
CREATE TABLE playback_attempts (
  id uuid PRIMARY KEY, request_key uuid NOT NULL UNIQUE, station_id uuid NOT NULL, stream_url_id uuid NOT NULL,
  created_at timestamptz NOT NULL, UNIQUE (id,station_id,stream_url_id),
  FOREIGN KEY (station_id,stream_url_id) REFERENCES station_streams
);
CREATE INDEX playback_attempts_history ON playback_attempts (station_id,stream_url_id,created_at);
CREATE TABLE playback_observations (
  id uuid PRIMARY KEY, attempt_id uuid NOT NULL, station_id uuid NOT NULL, stream_url_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0), observed_at timestamptz,
  observer_kind text NOT NULL CHECK (observer_kind IN ('automated','human','historical')),
  playback_start_result text NOT NULL CHECK (playback_start_result IN ('not_tested','passed','failed','inconclusive')),
  playback_continuity_result text NOT NULL CHECK (playback_continuity_result IN ('not_tested','passed','failed','inconclusive')),
  video_image_result text NOT NULL CHECK (video_image_result IN ('not_tested','passed','failed','inconclusive')),
  human_audible_result text NOT NULL CHECK (human_audible_result IN ('not_tested','passed','failed','inconclusive')),
  error_code text, evidence_ref text, created_at timestamptz NOT NULL,
  UNIQUE (attempt_id,revision), UNIQUE (id,station_id,stream_url_id),
  CHECK (human_audible_result <> 'passed' OR
         (observer_kind IN ('human','historical') AND evidence_ref IS NOT NULL)),
  FOREIGN KEY (station_id,stream_url_id) REFERENCES station_streams,
  FOREIGN KEY (attempt_id,station_id,stream_url_id) REFERENCES playback_attempts (id,station_id,stream_url_id)
);
CREATE INDEX playback_observations_history ON playback_observations (station_id,stream_url_id,observed_at DESC);
CREATE TABLE work_outbox (
  id uuid PRIMARY KEY, work_item_id uuid NOT NULL REFERENCES audit_work_items,
  generation integer NOT NULL CHECK (generation >= 0), event_type text NOT NULL,
  created_at timestamptz NOT NULL, delivered_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0), UNIQUE (work_item_id,generation,event_type)
);
CREATE TABLE station_status_events (
  id uuid PRIMARY KEY, station_id uuid NOT NULL REFERENCES stations, stream_url_id uuid,
  from_status text CHECK (from_status IN ('pending','active','inactive')),
  to_status text NOT NULL CHECK (to_status IN ('pending','active','inactive')),
  reason_code text NOT NULL, policy_version text NOT NULL, audit_result_id uuid,
  playback_observation_id uuid, authorization_assessment_id uuid, authorization_coverage text,
  authorization_stream_url_id uuid, occurred_at timestamptz NOT NULL, actor text NOT NULL,
  FOREIGN KEY (station_id,stream_url_id) REFERENCES station_streams,
  FOREIGN KEY (playback_observation_id,station_id,stream_url_id) REFERENCES playback_observations (id,station_id,stream_url_id),
  FOREIGN KEY (audit_result_id,stream_url_id) REFERENCES audit_results (id,stream_url_id),
  FOREIGN KEY (authorization_assessment_id,station_id,authorization_coverage) REFERENCES authorization_assessments (id,station_id,coverage),
  FOREIGN KEY (authorization_assessment_id,station_id,authorization_stream_url_id) REFERENCES authorization_assessments (id,station_id,stream_url_id),
  CHECK (playback_observation_id IS NULL OR stream_url_id IS NOT NULL),
  CHECK (audit_result_id IS NULL OR stream_url_id IS NOT NULL),
  CHECK (((authorization_assessment_id IS NULL AND authorization_coverage IS NULL AND authorization_stream_url_id IS NULL)
    OR (authorization_assessment_id IS NOT NULL AND authorization_coverage = 'station' AND authorization_stream_url_id IS NULL)
    OR (authorization_assessment_id IS NOT NULL AND authorization_coverage = 'stream' AND stream_url_id IS NOT NULL
        AND authorization_stream_url_id IS NOT NULL AND authorization_stream_url_id = stream_url_id)) IS TRUE)
);
CREATE INDEX station_status_events_history ON station_status_events (station_id,occurred_at DESC);
CREATE TABLE admin_events (
  id uuid PRIMARY KEY, occurred_at timestamptz NOT NULL,
  actor_type text NOT NULL CHECK (actor_type IN ('owner','system','unattributed')), action text NOT NULL,
  station_id uuid REFERENCES stations, source_id uuid REFERENCES sources, import_id uuid REFERENCES imports,
  audit_run_id uuid REFERENCES audit_runs, stream_url_id uuid REFERENCES stream_urls,
  details jsonb CHECK (details IS NULL OR jsonb_typeof(details) = 'object'), request_id uuid
);
CREATE TABLE station_stream_changes (
  id uuid PRIMARY KEY, station_id uuid NOT NULL, stream_url_id uuid NOT NULL,
  old_preference_order integer, new_preference_order integer, old_is_primary boolean, new_is_primary boolean,
  old_enabled boolean, new_enabled boolean, event_id uuid REFERENCES admin_events, changed_at timestamptz NOT NULL,
  FOREIGN KEY (station_id,stream_url_id) REFERENCES station_streams
);
CREATE TABLE reconciliation_conflicts (
  id uuid PRIMARY KEY, import_id uuid REFERENCES imports, entry_id uuid REFERENCES source_entries,
  station_id uuid REFERENCES stations, stream_url_id uuid REFERENCES stream_urls, conflict_type text NOT NULL,
  state text NOT NULL CHECK (state IN ('open','resolved','dismissed')),
  details jsonb CHECK (details IS NULL OR jsonb_typeof(details) = 'object'),
  created_at timestamptz NOT NULL, resolved_at timestamptz, resolution_event_id uuid REFERENCES admin_events
);
CREATE TABLE catalog_revisions (
  kind text PRIMARY KEY CHECK (kind IN ('tv','radio')), revision bigint NOT NULL CHECK (revision >= 0),
  updated_at timestamptz NOT NULL
);

-- Digests locate candidates; exact comparisons decide identity.
CREATE FUNCTION check_source_legacy_key() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.legacy_key IS NOT NULL THEN
    IF current_setting('transaction_isolation') = 'repeatable read' THEN
      RAISE EXCEPTION 'Use read committed o serializable para esta operación' USING ERRCODE = '0A000';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(encode(digest(NEW.legacy_key,'sha256'),'hex'), 101));
    IF EXISTS (SELECT 1 FROM sources s WHERE digest(s.legacy_key,'sha256') = digest(NEW.legacy_key,'sha256')
               AND s.legacy_key = NEW.legacy_key AND s.id <> NEW.id) THEN
      RAISE EXCEPTION 'Identificador de fuente duplicado' USING ERRCODE = '23505';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER sources_unique_legacy BEFORE INSERT OR UPDATE OF legacy_key ON sources
FOR EACH ROW EXECUTE FUNCTION check_source_legacy_key();

CREATE FUNCTION check_stream_url_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('transaction_isolation') = 'repeatable read' THEN
    RAISE EXCEPTION 'Use read committed o serializable para esta operación' USING ERRCODE = '0A000';
  END IF;
  IF NEW.normalized_digest <> digest(NEW.normalized_url,'sha256') THEN
    RAISE EXCEPTION 'Digest de URL incorrecto' USING ERRCODE = '23514';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.normalization_version || ':' || encode(NEW.normalized_digest,'hex'), 102));
  IF EXISTS (SELECT 1 FROM stream_urls s WHERE s.normalization_version = NEW.normalization_version
             AND s.normalized_digest = NEW.normalized_digest AND s.normalized_url = NEW.normalized_url AND s.id <> NEW.id) THEN
    RAISE EXCEPTION 'URL normalizada duplicada' USING ERRCODE = '23505';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER stream_urls_unique_exact BEFORE INSERT OR UPDATE OF normalized_url,normalization_version,normalized_digest ON stream_urls
FOR EACH ROW EXECUTE FUNCTION check_stream_url_identity();

CREATE FUNCTION check_station_identifier() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('transaction_isolation') = 'repeatable read' THEN
    RAISE EXCEPTION 'Use read committed o serializable para esta operación' USING ERRCODE = '0A000';
  END IF;
  IF NEW.identifier_digest <> digest(NEW.identifier,'sha256') THEN
    RAISE EXCEPTION 'Digest de identificador incorrecto' USING ERRCODE = '23514';
  END IF;
  IF NEW.identity_kind = 'legacy_id' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.namespace || ':' || encode(NEW.identifier_digest,'hex'), 103));
    IF EXISTS (SELECT 1 FROM station_identifiers i WHERE i.namespace = NEW.namespace
               AND i.identifier_digest = NEW.identifier_digest AND i.identifier = NEW.identifier
               AND i.identity_kind = 'legacy_id' AND i.id <> NEW.id) THEN
      RAISE EXCEPTION 'Identificador legado duplicado' USING ERRCODE = '23505';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER station_identifiers_unique_legacy BEFORE INSERT OR UPDATE OF namespace,identifier,identifier_digest,identity_kind ON station_identifiers
FOR EACH ROW EXECUTE FUNCTION check_station_identifier();

CREATE FUNCTION require_confirmed_entry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE link_decision text;
BEGIN
  IF NEW.entry_id IS NOT NULL THEN
    SELECT decision INTO link_decision FROM entry_station_links
      WHERE entry_id = NEW.entry_id AND station_id = NEW.station_id FOR UPDATE;
    IF link_decision IS DISTINCT FROM 'confirmed' THEN
      RAISE EXCEPTION 'La procedencia necesita un enlace confirmado' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER provenance_claims_confirmed BEFORE INSERT OR UPDATE OF entry_id,station_id ON provenance_claims
FOR EACH ROW EXECUTE FUNCTION require_confirmed_entry();
CREATE TRIGGER station_stream_provenance_confirmed BEFORE INSERT OR UPDATE OF entry_id,station_id ON station_stream_provenance
FOR EACH ROW EXECUTE FUNCTION require_confirmed_entry();
CREATE FUNCTION protect_confirmed_entry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.decision <> 'confirmed' AND
    (EXISTS (SELECT 1 FROM provenance_claims WHERE entry_id = OLD.entry_id AND station_id = OLD.station_id)
     OR EXISTS (SELECT 1 FROM station_stream_provenance WHERE entry_id = OLD.entry_id AND station_id = OLD.station_id)) THEN
    RAISE EXCEPTION 'El enlace tiene procedencias dependientes' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER entry_station_links_protect BEFORE UPDATE OF decision ON entry_station_links
FOR EACH ROW EXECUTE FUNCTION protect_confirmed_entry();

CREATE FUNCTION reject_history_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'El historial es inmutable' USING ERRCODE = '55000';
END $$;
CREATE TRIGGER audit_results_append_only BEFORE UPDATE OR DELETE ON audit_results FOR EACH ROW EXECUTE FUNCTION reject_history_mutation();
CREATE TRIGGER playback_attempts_append_only BEFORE UPDATE OR DELETE ON playback_attempts FOR EACH ROW EXECUTE FUNCTION reject_history_mutation();
CREATE TRIGGER playback_observations_append_only BEFORE UPDATE OR DELETE ON playback_observations FOR EACH ROW EXECUTE FUNCTION reject_history_mutation();
CREATE TRIGGER authorization_assessments_append_only BEFORE UPDATE OR DELETE ON authorization_assessments FOR EACH ROW EXECUTE FUNCTION reject_history_mutation();
CREATE TRIGGER station_status_events_append_only BEFORE UPDATE OR DELETE ON station_status_events FOR EACH ROW EXECUTE FUNCTION reject_history_mutation();
CREATE TRIGGER admin_events_append_only BEFORE UPDATE OR DELETE ON admin_events FOR EACH ROW EXECUTE FUNCTION reject_history_mutation();
CREATE TRIGGER station_stream_changes_append_only BEFORE UPDATE OR DELETE ON station_stream_changes FOR EACH ROW EXECUTE FUNCTION reject_history_mutation();
