CREATE TABLE public.import_artifacts (
  import_id uuid PRIMARY KEY REFERENCES public.imports,
  original_bytes bytea NOT NULL CHECK (octet_length(original_bytes) BETWEEN 1 AND 5242880),
  sha256 bytea NOT NULL CHECK (sha256 = digest(original_bytes,'sha256')),
  created_at timestamptz NOT NULL
);
ALTER TABLE public.import_artifacts OWNER TO m3ua_db_owner;
CREATE TRIGGER import_artifacts_append_only BEFORE UPDATE OR DELETE ON public.import_artifacts
FOR EACH ROW EXECUTE FUNCTION public.reject_history_mutation();
GRANT SELECT ON public.import_artifacts TO m3ua_catalog_admin,m3ua_internal_jobs;
GRANT INSERT ON public.import_artifacts TO m3ua_internal_jobs;
