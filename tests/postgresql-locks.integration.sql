CREATE FUNCTION pg_temp.phase5_lock_denied(statement text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE actual text;
BEGIN
  BEGIN EXECUTE statement;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS actual = RETURNED_SQLSTATE;
    IF actual = '42501' THEN RETURN; END IF;
    RAISE EXCEPTION 'SQLSTATE inesperado: %, esperado 42501',actual;
  END;
  RAISE EXCEPTION 'La operación debió ser denegada';
END $$;
INSERT INTO public.stations (id,kind,name,name_search,sort_key,sort_prefix,enabled,geography_key,geography_version,created_at,updated_at)
VALUES ('30000000-0000-0000-0000-000000000001','tv','test','test','\x74','\x74',false,'CL','1',now(),now());
INSERT INTO public.stream_urls (id,original_url,normalized_url,normalization_version,normalized_digest,protocol,created_at,updated_at)
VALUES ('30000000-0000-0000-0000-000000000002','https://example.invalid/lock','https://example.invalid/lock','1',
  digest('https://example.invalid/lock','sha256'),'https',now(),now());
INSERT INTO public.station_streams VALUES
 ('30000000-0000-0000-0000-000000000001','30000000-0000-0000-0000-000000000002',0,true,false,now(),now());
INSERT INTO public.playback_attempts VALUES
 ('30000000-0000-0000-0000-000000000003','30000000-0000-0000-0000-000000000004',
  '30000000-0000-0000-0000-000000000001','30000000-0000-0000-0000-000000000002',now());
SET LOCAL ROLE m3ua_public_read;
SELECT pg_temp.phase5_lock_denied('SELECT public.m3ua_lock_station(''30000000-0000-0000-0000-000000000001'')');
RESET ROLE;
SET LOCAL ROLE m3ua_internal_jobs;
DO $$
BEGIN
  IF NOT public.m3ua_lock_station('30000000-0000-0000-0000-000000000001') OR
     NOT public.m3ua_lock_attempt('30000000-0000-0000-0000-000000000003',
       '30000000-0000-0000-0000-000000000001','30000000-0000-0000-0000-000000000002') OR
     public.m3ua_lock_attempt('30000000-0000-0000-0000-000000000003',
       '30000000-0000-0000-0000-000000000001','30000000-0000-0000-0000-000000000001') THEN
    RAISE EXCEPTION 'Bloqueo de relación incorrecta';
  END IF;
END $$;
RESET ROLE;
