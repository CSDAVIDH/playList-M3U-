#!/usr/bin/env python3
"""Copia verificable del inventario en un esquema PostgreSQL local privado."""

import argparse
from contextlib import closing, suppress
import csv
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile

from clean import check_wal, private_root
from classify_inventory import private_file
from export_stage4 import SCHEMA, TABLES, assessment
from import_inventory import json_text
from prepare_import import digest_file


def docker(args, **kwargs):
    result = subprocess.run(["docker", *args], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, **kwargs)
    if result.returncode:
        raise ValueError("Falló una operación local de PostgreSQL")
    return result.stdout


def verify_target(backup):
    info = json.loads(docker(["inspect", "m3ua-postgres"]))[0]
    ports = info["NetworkSettings"]["Ports"].get("5432/tcp")
    if (info["Name"] != "/m3ua-postgres" or not info["State"]["Running"] or not ports or
            len(ports) != 1 or ports[0]["HostIp"] != "127.0.0.1" or ports[0]["HostPort"] != "5433"):
        raise ValueError("El destino no es el PostgreSQL local autorizado")
    identity = docker(["exec", "m3ua-postgres", "psql", "-X", "-U", "m3ua", "-d", "m3ua",
                       "-v", "ON_ERROR_STOP=1", "-Atc",
                       "SELECT current_database(),current_user,current_setting('server_version')"]).decode().strip()
    if identity != "m3ua|m3ua|16.15":
        raise ValueError("La identidad PostgreSQL no coincide")
    backup = private_file(Path(backup).resolve())
    with backup.open("rb") as file:
        docker(["exec", "-i", "m3ua-postgres", "pg_restore", "--list"], stdin=file)
    return digest_file(backup)


def rows(db, table):
    if table == "stage4_assessments":
        for identifier, serialized in db.execute("SELECT id,metadata_json FROM stage3_groups ORDER BY rowid"):
            yield {"group_id": identifier, **assessment(json.loads(serialized))}
    else:
        for row in db.execute(f'SELECT * FROM "{table}" ORDER BY rowid'):
            yield dict(row)


def checksum_query(table):
    return ("SELECT count(*)::text || '|' || "
            "encode(sha256(convert_to(coalesce(string_agg("
            "encode(sha256(convert_to(payload,'UTF8')),'hex') || chr(10), '' ORDER BY ordinal),''),'UTF8')),'hex') "
            f'FROM "{SCHEMA}"."{table}"')


def compute_checksums(db, table_names):
    checksums = {}
    for table in table_names:
        hashed = hashlib.sha256()
        count = 0
        for count, item in enumerate(rows(db, table), 1):
            payload = json_text(item)
            hashed.update(hashlib.sha256(payload.encode()).hexdigest().encode() + b"\n")
        checksums[table] = {"count": count, "sha256": hashed.hexdigest()}
    return checksums


def reconcile(database, db_hash, backup_hash, summary_path, checksums):
    table_names = tuple(checksums)
    queries = " UNION ALL ".join(
        f"SELECT '{table}|' || x.value FROM ({checksum_query(table)}) AS x(value)" for table in table_names)
    actual = docker(["exec", "m3ua-postgres", "psql", "-X", "-U", "m3ua", "-d", "m3ua",
                     "-v", "ON_ERROR_STOP=1", "-Atc", queries]).decode().splitlines()
    expected = [f'{table}|{checksums[table]["count"]}|{checksums[table]["sha256"]}' for table in table_names]
    if len(actual) != len(expected) or set(actual) != set(expected):
        raise ValueError("La conciliación PostgreSQL posterior a la transacción falló")
    relations = docker(["exec", "m3ua-postgres", "psql", "-X", "-U", "m3ua", "-d", "m3ua",
                        "-v", "ON_ERROR_STOP=1", "-Atc", f"""
        SELECT
          (SELECT count(*) FROM "{SCHEMA}".stage3_members m
           LEFT JOIN "{SCHEMA}".appearances a ON a.payload::jsonb->>'id'=m.payload::jsonb->>'appearance_id'
           WHERE a.ordinal IS NULL),
          (SELECT count(*) FROM "{SCHEMA}".stage3_members m
           LEFT JOIN "{SCHEMA}".stage3_groups g ON g.payload::jsonb->>'id'=m.payload::jsonb->>'group_id'
           WHERE m.payload::jsonb->>'group_id' IS NOT NULL AND g.ordinal IS NULL),
          (SELECT count(*) FROM "{SCHEMA}".appearances a
           LEFT JOIN "{SCHEMA}".source_inputs s
             ON s.payload::jsonb->>'source_id'=a.payload::jsonb->>'source_id'
             AND s.payload::jsonb->>'sha256'=a.payload::jsonb->>'source_sha256'
           WHERE s.ordinal IS NULL)
    """]).decode().strip()
    if relations != "0|0|0":
        raise ValueError("La conciliación de procedencias y relaciones falló")
    permissions = docker(["exec", "m3ua-postgres", "psql", "-X", "-U", "m3ua", "-d", "m3ua",
                          "-v", "ON_ERROR_STOP=1", "-Atc", f"""
        SELECT (SELECT count(*) FROM pg_namespace n, LATERAL aclexplode(n.nspacl) a
                WHERE n.nspname='{SCHEMA}' AND a.grantee=0)
             + (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace,
                LATERAL aclexplode(c.relacl) a WHERE n.nspname='{SCHEMA}' AND a.grantee=0)
    """]).decode().strip()
    if permissions != "0":
        raise ValueError("El esquema tiene permisos públicos inesperados")
    check_wal(database)
    if digest_file(database) != db_hash:
        raise ValueError("El inventario cambió durante la conciliación")
    summary = {"schema": SCHEMA, "input_sha256": db_hash, "backup_sha256": backup_hash,
               "tables": checksums, "public_grants": 0, "activation_performed": False}
    descriptor = os.open(summary_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as file:
        json.dump(summary, file, ensure_ascii=False, indent=2, sort_keys=True)
        file.write("\n")
    return summary


def verify_existing(database, backup, output, project):
    database = private_file(Path(database).resolve())
    check_wal(database)
    output = private_root(Path(output), Path(project).resolve())
    if output == database.parent or output in database.parents or database.parent in output.parents:
        raise ValueError("La salida debe estar separada del inventario")
    summary_path = output / "postgres_summary.json"
    if summary_path.exists() or summary_path.is_symlink():
        raise ValueError("La conciliación PostgreSQL ya existe")
    backup_hash = verify_target(backup)
    db_hash = digest_file(database)
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok" or db.execute("PRAGMA foreign_key_check").fetchone():
            raise ValueError("El inventario no pasó las verificaciones")
        db.execute("BEGIN")
        checksums = compute_checksums(db, (*TABLES, "stage4_assessments"))
    return reconcile(database, db_hash, backup_hash, summary_path, checksums)


def import_database(database, backup, output, project):
    database = private_file(Path(database).resolve())
    check_wal(database)
    output = private_root(Path(output), Path(project).resolve())
    if output == database.parent or output in database.parents or database.parent in output.parents:
        raise ValueError("La salida debe estar separada del inventario")
    summary_path = output / "postgres_summary.json"
    if summary_path.exists() or summary_path.is_symlink():
        raise ValueError("La conciliación PostgreSQL ya existe")
    backup_hash = verify_target(backup)
    db_hash = digest_file(database)
    table_names = (*TABLES, "stage4_assessments")
    checksums = {}
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok" or db.execute("PRAGMA foreign_key_check").fetchone():
            raise ValueError("El inventario no pasó las verificaciones")
        db.execute("BEGIN")
        command = ["docker", "exec", "-i", "m3ua-postgres", "psql", "-X", "-U", "m3ua", "-d", "m3ua",
                   "-v", "ON_ERROR_STOP=1", "-q"]
        with tempfile.TemporaryFile(dir=output) as errors:
            process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                                       stderr=errors, text=True, encoding="utf-8")
            try:
                stream = process.stdin
                if stream is None:
                    raise ValueError("No se pudo abrir la importación PostgreSQL")
                stream.write(f'BEGIN;\nCREATE SCHEMA "{SCHEMA}";\nREVOKE ALL ON SCHEMA "{SCHEMA}" FROM PUBLIC;\n')
                for table in table_names:
                    stream.write(f'CREATE TABLE "{SCHEMA}"."{table}" (ordinal bigint PRIMARY KEY, '
                                 "payload text NOT NULL CHECK (jsonb_typeof(payload::jsonb)='object'));\n")
                    stream.write(f'COPY "{SCHEMA}"."{table}" (ordinal,payload) FROM STDIN WITH (FORMAT CSV);\n')
                    writer = csv.writer(stream, lineterminator="\n")
                    hashed = hashlib.sha256()
                    count = 0
                    for count, item in enumerate(rows(db, table), 1):
                        payload = json_text(item)
                        hashed.update(hashlib.sha256(payload.encode()).hexdigest().encode() + b"\n")
                        writer.writerow((count, payload))
                    stream.write("\\.\n")
                    checksums[table] = {"count": count, "sha256": hashed.hexdigest()}
                stream.write(f'REVOKE ALL ON ALL TABLES IN SCHEMA "{SCHEMA}" FROM PUBLIC;\n')
                for table, expected in checksums.items():
                    query = checksum_query(table)
                    expected_value = f'{expected["count"]}|{expected["sha256"]}'
                    stream.write(f"DO $check$ BEGIN IF ({query}) <> '{expected_value}' THEN "
                                 "RAISE EXCEPTION 'Fallo de conciliacion'; END IF; END $check$;\n")
                stream.write(f"""
                    CREATE UNIQUE INDEX appearances_id ON "{SCHEMA}".appearances ((payload::jsonb->>'id'));
                    CREATE UNIQUE INDEX groups_id ON "{SCHEMA}".stage3_groups ((payload::jsonb->>'id'));
                    CREATE UNIQUE INDEX members_appearance_id ON "{SCHEMA}".stage3_members
                      ((payload::jsonb->>'appearance_id'));
                    ANALYZE "{SCHEMA}".appearances;
                    ANALYZE "{SCHEMA}".stage3_groups;
                    ANALYZE "{SCHEMA}".stage3_members;
                """)
                stream.write(f"""
                    DO $check$ BEGIN
                      IF EXISTS (
                        SELECT 1 FROM "{SCHEMA}".stage3_members m
                        LEFT JOIN "{SCHEMA}".appearances a
                          ON a.payload::jsonb->>'id'=m.payload::jsonb->>'appearance_id'
                        WHERE a.ordinal IS NULL
                      ) OR EXISTS (
                        SELECT 1 FROM "{SCHEMA}".stage3_members m
                        LEFT JOIN "{SCHEMA}".stage3_groups g
                          ON g.payload::jsonb->>'id'=m.payload::jsonb->>'group_id'
                        WHERE m.payload::jsonb->>'group_id' IS NOT NULL AND g.ordinal IS NULL
                      ) THEN RAISE EXCEPTION 'Fallo de relaciones'; END IF;
                    END $check$;
                """)
                check_wal(database)
                if digest_file(database) != db_hash:
                    raise ValueError("El inventario cambió durante la importación")
                stream.write("COMMIT;\n")
                stream.close()
                if process.wait():
                    raise ValueError("La importación PostgreSQL falló o se revirtió")
            finally:
                if process.stdin and not process.stdin.closed:
                    with suppress(BrokenPipeError):
                        process.stdin.close()
                process.wait()
    return reconcile(database, db_hash, backup_hash, summary_path, checksums)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", required=True)
    parser.add_argument("--backup", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--project", required=True)
    parser.add_argument("--verify-existing", action="store_true")
    args = parser.parse_args()
    operation = verify_existing if args.verify_existing else import_database
    result = operation(args.database, args.backup, args.output, args.project)
    print(json.dumps({"schema": result["schema"], "tables_verified": len(result["tables"]),
                      "activation_performed": False}))


if __name__ == "__main__":
    main()
