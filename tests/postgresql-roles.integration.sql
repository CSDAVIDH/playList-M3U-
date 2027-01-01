CREATE FUNCTION pg_temp.phase5_denied(statement text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE actual text;
BEGIN
  BEGIN
    EXECUTE statement;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS actual = RETURNED_SQLSTATE;
    IF actual = '42501' THEN RETURN; END IF;
    RAISE EXCEPTION 'SQLSTATE inesperado: %, esperado 42501',actual;
  END;
  RAISE EXCEPTION 'La operación debió ser denegada';
END $$;

DO $$
BEGIN
  IF (SELECT count(*) FROM pg_roles WHERE rolname IN
      ('m3ua_db_owner','m3ua_catalog_admin','m3ua_public_read','m3ua_internal_jobs')
      AND NOT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole
      AND NOT rolreplication AND NOT rolbypassrls) <> 4 THEN
    RAISE EXCEPTION 'Los roles no son grupos restringidos';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid WHERE r.rolname IN
      ('m3ua_db_owner','m3ua_catalog_admin','m3ua_public_read','m3ua_internal_jobs')) THEN
    RAISE EXCEPTION 'Los roles no deben tener miembros todavía';
  END IF;
  IF has_table_privilege('public','public.public_streams','SELECT') OR
     has_table_privilege('public','public.stations','SELECT') THEN
    RAISE EXCEPTION 'PUBLIC no debe recibir acceso al catálogo';
  END IF;
END $$;

INSERT INTO public.stations (id,kind,name,name_search,sort_key,sort_prefix,enabled,geography_key,geography_version,created_at,updated_at)
VALUES
 ('10000000-0000-0000-0000-000000000001','tv','visible','visible','\x76','\x76',true,'CL','1',now(),now()),
 ('10000000-0000-0000-0000-000000000002','radio','hidden','hidden','\x68','\x68',false,'CL','1',now(),now());
INSERT INTO public.stream_urls (id,original_url,normalized_url,normalization_version,normalized_digest,protocol,created_at,updated_at)
VALUES ('10000000-0000-0000-0000-000000000101','https://example.invalid/phase5','https://example.invalid/phase5','1',
  digest('https://example.invalid/phase5','sha256'),'https',now(),now());
INSERT INTO public.station_streams VALUES
 ('10000000-0000-0000-0000-000000000001','10000000-0000-0000-0000-000000000101',0,true,true,now(),now()),
 ('10000000-0000-0000-0000-000000000002','10000000-0000-0000-0000-000000000101',0,true,true,now(),now());
SET CONSTRAINTS ALL IMMEDIATE;
SET CONSTRAINTS ALL DEFERRED;
CREATE TEMP TABLE stations (id uuid PRIMARY KEY, changed integer NOT NULL DEFAULT 0);
INSERT INTO pg_temp.stations (id) VALUES ('10000000-0000-0000-0000-000000000003');
CREATE FUNCTION pg_temp.mark_shadow_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.changed := OLD.changed + 1; RETURN NEW; END $$;
CREATE TRIGGER mark_shadow_update BEFORE UPDATE ON pg_temp.stations
FOR EACH ROW EXECUTE FUNCTION pg_temp.mark_shadow_update();

SET LOCAL ROLE m3ua_public_read;
DO $$
BEGIN
  IF (SELECT count(*) FROM public.public_stations) <> 1 OR (SELECT count(*) FROM public.public_streams) <> 1 THEN
    RAISE EXCEPTION 'Las vistas públicas exponen registros deshabilitados';
  END IF;
  IF has_table_privilege(current_user,'public.stations','SELECT') OR
     has_table_privilege(current_user,'public.stations','INSERT') OR
     has_table_privilege(current_user,'public.stations','UPDATE') OR
     has_table_privilege(current_user,'public.stations','DELETE') OR
     has_schema_privilege(current_user,'public','CREATE') OR
     pg_has_role(current_user,'m3ua_db_owner','MEMBER') THEN
    RAISE EXCEPTION 'La lectura pública tiene privilegios excesivos';
  END IF;
END $$;
SELECT pg_temp.phase5_denied('SELECT * FROM public.import_records');
SELECT pg_temp.phase5_denied('UPDATE public.stations SET enabled=false');
SELECT pg_temp.phase5_denied('INSERT INTO public.admin_events DEFAULT VALUES');
RESET ROLE;

SET LOCAL ROLE m3ua_catalog_admin;
INSERT INTO public.stations (id,kind,name,name_search,sort_key,sort_prefix,enabled,geography_key,geography_version,created_at,updated_at)
VALUES ('10000000-0000-0000-0000-000000000003','tv','admin','admin','\x61','\x61',false,'CL','1',now(),now());
INSERT INTO public.station_streams VALUES
 ('10000000-0000-0000-0000-000000000003','10000000-0000-0000-0000-000000000101',0,true,false,now(),now());
SET CONSTRAINTS ALL IMMEDIATE;
SET CONSTRAINTS ALL DEFERRED;
SELECT pg_temp.phase5_denied('UPDATE public.stations SET status=''active''');
SELECT pg_temp.phase5_denied('DELETE FROM public.stations');
SELECT pg_temp.phase5_denied('UPDATE public.playback_observations SET revision=1');
SELECT pg_temp.phase5_denied('SELECT * FROM public.schema_migrations');
RESET ROLE;
DO $$
BEGIN
  IF (SELECT changed FROM pg_temp.stations WHERE id='10000000-0000-0000-0000-000000000003') <> 0 THEN
    RAISE EXCEPTION 'El trigger resolvió una tabla temporal no confiable';
  END IF;
END $$;

SET LOCAL ROLE m3ua_internal_jobs;
INSERT INTO public.stations (id,kind,name,name_search,sort_key,sort_prefix,enabled,geography_key,geography_version,created_at,updated_at)
VALUES ('10000000-0000-0000-0000-000000000004','radio','job','job','\x6a','\x6a',false,'CL','1',now(),now());
INSERT INTO public.station_streams VALUES
 ('10000000-0000-0000-0000-000000000004','10000000-0000-0000-0000-000000000101',0,true,false,now(),now());
SET CONSTRAINTS ALL IMMEDIATE;
SET CONSTRAINTS ALL DEFERRED;
SELECT pg_temp.phase5_denied('UPDATE public.stations SET status=''active''');
SELECT pg_temp.phase5_denied('UPDATE public.stations SET enabled=true');
SELECT pg_temp.phase5_denied('INSERT INTO public.authorization_assessments DEFAULT VALUES');
SELECT pg_temp.phase5_denied('DELETE FROM public.audit_results');
RESET ROLE;
