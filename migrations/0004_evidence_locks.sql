CREATE FUNCTION public.m3ua_lock_station(target_station uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM 1 FROM public.stations WHERE id=target_station FOR UPDATE;
  RETURN FOUND;
END $$;
CREATE FUNCTION public.m3ua_lock_attempt(target_attempt uuid, target_station uuid, target_stream uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM 1 FROM public.playback_attempts
    WHERE id=target_attempt AND station_id=target_station AND stream_url_id=target_stream FOR UPDATE;
  RETURN FOUND;
END $$;
ALTER FUNCTION public.m3ua_lock_station(uuid) OWNER TO m3ua_db_owner;
ALTER FUNCTION public.m3ua_lock_attempt(uuid,uuid,uuid) OWNER TO m3ua_db_owner;
REVOKE ALL ON FUNCTION public.m3ua_lock_station(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.m3ua_lock_attempt(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.m3ua_lock_station(uuid),public.m3ua_lock_attempt(uuid,uuid,uuid)
  TO m3ua_catalog_admin,m3ua_internal_jobs;
