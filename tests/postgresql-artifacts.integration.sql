CREATE FUNCTION pg_temp.phase5_artifact_denied(statement text, expected text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE actual text;
BEGIN
  BEGIN
    EXECUTE statement;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS actual = RETURNED_SQLSTATE;
    IF actual = expected THEN RETURN; END IF;
    RAISE EXCEPTION 'SQLSTATE inesperado: %, esperado %',actual,expected;
  END;
  RAISE EXCEPTION 'La operación debió fallar';
END $$;
INSERT INTO public.sources (id,legacy_key,created_at,updated_at)
VALUES ('20000000-0000-0000-0000-000000000001','artifact-test',now(),now());
INSERT INTO public.imports (id,source_id,idempotency_key,parser_version,state,created_at)
VALUES ('20000000-0000-0000-0000-000000000002','20000000-0000-0000-0000-000000000001',
  '20000000-0000-0000-0000-000000000003','test','staging',now());
SET LOCAL ROLE m3ua_internal_jobs;
INSERT INTO public.import_artifacts (import_id,original_bytes,sha256,created_at)
VALUES ('20000000-0000-0000-0000-000000000002',convert_to('synthetic','UTF8'),digest('synthetic','sha256'),now());
SELECT pg_temp.phase5_artifact_denied('UPDATE public.import_artifacts SET original_bytes=original_bytes','42501');
SELECT pg_temp.phase5_artifact_denied('DELETE FROM public.import_artifacts','42501');
RESET ROLE;
SET LOCAL ROLE m3ua_public_read;
SELECT pg_temp.phase5_artifact_denied('SELECT * FROM public.import_artifacts','42501');
RESET ROLE;
SELECT pg_temp.phase5_artifact_denied($sql$
 UPDATE public.import_artifacts SET original_bytes=convert_to('different','UTF8')
$sql$,'55000');
