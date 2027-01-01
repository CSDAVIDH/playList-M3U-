#!/usr/bin/env python3
"""Importación privada y conciliación sin modificar los archivos originales."""

from collections import Counter
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import tempfile
import unicodedata

from clean import assessment, digest, m3u_records, private_root, valid_url
from fetch_sources import write_manifest
from prepare_import import digest_file, iter_verified_inputs, verify_file


HISTORICAL_TABLES = ("occurrences", "entries", "snapshot_attempt_entries", "catalog_records", "catalog_urls")


def json_text(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def media_scope(scope, group):
    normalized = unicodedata.normalize("NFKD", group.strip().casefold())
    normalized = "".join(char for char in normalized if not unicodedata.combining(char))
    if scope == "vod" and normalized not in ("canais", "canales", "tv", "television", "live"):
        return "vod"
    return "live"


def vod_metadata(item, source):
    group = unicodedata.normalize("NFKD", item["group"].strip().casefold())
    group = "".join(char for char in group if not unicodedata.combining(char))
    attrs = item["attributes"]
    title = attrs.get("tvg-name", "").strip() or item["name"]
    season_group = re.fullmatch(r"(.+?)\s+temporada\s+(\d{1,2})", item["group"].strip(), re.I)
    series = group in ("seriado", "series", "serie") or bool(season_group)
    movie = group in ("filmes", "filme", "peliculas", "pelicula", "movies", "movie") or (
        source == "raiseryt" and group.startswith("filmes "))
    match = (re.search(r"\bT(\d{1,2})\s*\|\s*EP(\d{1,3})\b", title, re.I)
             or re.search(r"\bS(\d{1,2})\s*E(\d{1,3})\b", title, re.I)
             or re.search(r"\b(\d{1,2})x(\d{1,3})\b", title, re.I))
    episode = re.match(r"^(?:epis[oó]dio|episodio|episode)\s*(\d{1,3})\b", title, re.I) if season_group else None
    return {
        "title": title,
        "kind": ("episode" if series and (match or episode) else "series" if series
                 else "movie" if movie else "other"),
        "series_name": (season_group.group(1).strip() if season_group else attrs.get("pltv-subgroup") or None)
                       if series else None,
        "season": (int(match.group(1)) if match else int(season_group.group(2)) if season_group else None)
                  if series else None,
        "episode": (int(match.group(2)) if match else int(episode.group(1)) if episode else None)
                   if series else None,
    }


def build(root, output, project):
    root = Path(root).resolve()
    output = private_root(Path(output), Path(project).resolve())
    if output == root or output in root.parents or root in output.parents:
        raise ValueError("La salida debe estar separada de las fuentes originales")
    destination = output / "inventory.sqlite"
    summary_path = output / "summary.json"
    if destination.exists() or destination.is_symlink() or summary_path.exists() or summary_path.is_symlink():
        raise ValueError("La salida ya existe; utiliza un directorio privado nuevo")

    plan_path = root / "import-plan.json"
    plan_bytes = plan_path.read_bytes()
    plan = json.loads(plan_bytes)
    if digest_file(root / "manifest.json") != plan["capture_manifest_sha256"]:
        raise ValueError("El índice de importación está desactualizado")
    handles, temp_name = tempfile.mkstemp(prefix=".inventory-", suffix=".sqlite", dir=output)
    os.close(handles)
    temporary = Path(temp_name)
    try:
        with closing(sqlite3.connect(temporary)) as db:
            db.executescript("""
                PRAGMA foreign_keys=ON;
                CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE source_inputs (
                    source_id TEXT NOT NULL, sha256 TEXT NOT NULL, scope TEXT NOT NULL,
                    format TEXT NOT NULL, data_json TEXT NOT NULL,
                    PRIMARY KEY (source_id, sha256)
                );
                CREATE TABLE appearances (
                    id TEXT PRIMARY KEY, source_id TEXT NOT NULL, source_sha256 TEXT NOT NULL,
                    ordinal INTEGER NOT NULL, line_number INTEGER, source_scope TEXT NOT NULL,
                    media_scope TEXT NOT NULL, media_type TEXT NOT NULL, classification TEXT NOT NULL,
                    confidence TEXT NOT NULL, verification TEXT NOT NULL, availability TEXT NOT NULL,
                    url TEXT NOT NULL, url_valid INTEGER NOT NULL, name TEXT NOT NULL,
                    identifier TEXT NOT NULL, logo TEXT NOT NULL, country TEXT NOT NULL,
                    language TEXT NOT NULL, group_name TEXT NOT NULL, malformed INTEGER NOT NULL,
                    attributes_json TEXT NOT NULL, original_json TEXT NOT NULL, evidence_json TEXT NOT NULL,
                    FOREIGN KEY (source_id, source_sha256) REFERENCES source_inputs(source_id, sha256),
                    UNIQUE (source_id, source_sha256, ordinal)
                );
                CREATE INDEX appearances_url ON appearances(url);
                CREATE TABLE vod_details (
                    appearance_id TEXT PRIMARY KEY REFERENCES appearances(id),
                    title TEXT NOT NULL, kind TEXT NOT NULL, series_name TEXT, season INTEGER, episode INTEGER
                );
                CREATE TABLE exact_urls (
                    url TEXT PRIMARY KEY, url_valid INTEGER NOT NULL, occurrence_count INTEGER NOT NULL,
                    live_count INTEGER NOT NULL, vod_count INTEGER NOT NULL
                );
                CREATE TABLE archived_files (
                    file TEXT PRIMARY KEY, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, metadata_json TEXT NOT NULL
                );
                CREATE TABLE historical_records (
                    id TEXT PRIMARY KEY, source_table TEXT NOT NULL, source_id TEXT,
                    url_hash TEXT, original_url TEXT, record_json TEXT NOT NULL
                );
                CREATE INDEX historical_lookup ON historical_records(source_id, url_hash);
                CREATE INDEX historical_url ON historical_records(source_id, original_url);
                CREATE TABLE historical_provenance (
                    record_id TEXT NOT NULL REFERENCES historical_records(id),
                    copy_index INTEGER NOT NULL, source_table TEXT NOT NULL,
                    PRIMARY KEY (record_id, copy_index, source_table)
                );
                CREATE TABLE reference_records (
                    id TEXT PRIMARY KEY, file_sha256 TEXT NOT NULL, ordinal INTEGER NOT NULL,
                    record_json TEXT NOT NULL, UNIQUE(file_sha256, ordinal)
                );
                CREATE TABLE reference_provenance (
                    record_id TEXT NOT NULL REFERENCES reference_records(id), copy_index INTEGER NOT NULL,
                    PRIMARY KEY(record_id, copy_index)
                );
                CREATE TABLE historical_hash_candidates (
                    hash_record_id TEXT NOT NULL REFERENCES historical_records(id),
                    candidate_record_id TEXT NOT NULL REFERENCES historical_records(id),
                    PRIMARY KEY(hash_record_id, candidate_record_id)
                );
                CREATE TABLE appearance_historical_links (
                    appearance_id TEXT NOT NULL REFERENCES appearances(id),
                    historical_record_id TEXT NOT NULL REFERENCES historical_records(id),
                    PRIMARY KEY(appearance_id, historical_record_id)
                );
            """)
            source_seen = set()
            counts = Counter()
            for meta, body in iter_verified_inputs(root):
                key = (meta["source_id"], meta["sha256"])
                if key in source_seen:
                    raise ValueError("El índice contiene una fuente y revisión duplicadas")
                source_seen.add(key)
                db.execute("INSERT INTO source_inputs VALUES (?,?,?,?,?)",
                           (*key, meta["scope"], meta["format"], json_text(meta)))
                items = m3u_records(body)
                for ordinal, item in enumerate(items):
                    source = meta["source_id"]
                    scope = media_scope(meta["scope"], item["group"])
                    if scope == "vod":
                        kind, classification, confidence, verification = "vod", "source_scope", "medium", "pending"
                        evidence = [{"basis": "vod_source_scope"}]
                    elif meta["scope"] == "vod":
                        kind, classification, confidence, verification = "tv", "provisional", "medium", "pending"
                        evidence = [{"kind": "tv", "basis": "explicit_live_group_in_vod_source"}]
                    else:
                        kind, classification, confidence, verification, evidence = assessment(
                            source, item["group"], item["attributes"], item["url"], name=item["name"])
                    identifier = digest(json_text([source, meta["sha256"], ordinal]).encode())
                    db.execute("INSERT INTO appearances VALUES (" + ",".join("?" * 24) + ")", (
                        identifier, source, meta["sha256"], ordinal, item["line_number"], meta["scope"],
                        scope, kind, classification, confidence, verification, "not_verifiable",
                        item["url"], int(valid_url(item["url"])), item["name"], item["identifier"],
                        item["logo"], item["country"], item["language"], item["group"], int(item["malformed"]),
                        json_text(item["attributes"]), json_text(item["original"]), json_text(evidence),
                    ))
                    if scope == "vod":
                        details = vod_metadata(item, source)
                        db.execute("INSERT INTO vod_details VALUES (?,?,?,?,?,?)",
                                   (identifier, details["title"], details["kind"], details["series_name"],
                                    details["season"], details["episode"]))
                    counts["appearances_" + scope] += 1
                counts["inputs"] += 1
            if source_seen != {(x["source_id"], x["sha256"]) for x in plan["playlist_inputs"]}:
                raise ValueError("No se importaron todas las listas del índice")

            for item in plan["archived_files"]:
                verify_file(root, item)
                db.execute("INSERT INTO archived_files VALUES (?,?,?,?)",
                           (item["file"], item["sha256"], item["bytes"], json_text(item)))
            for copy in plan["historical_copies"]:
                path = verify_file(root, copy)
                index = copy["index"]
                if copy["role"] == "sqlite":
                    with closing(sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)) as old:
                        old.row_factory = sqlite3.Row
                        tables = {r[0] for r in old.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                        for table in HISTORICAL_TABLES:
                            if table not in tables:
                                continue
                            for row in old.execute(f"SELECT * FROM {table}"):
                                values = dict(row)
                                payload = json_text(values)
                                record_id = digest(json_text([table, values]).encode())
                                db.execute("INSERT OR IGNORE INTO historical_records VALUES (?,?,?,?,?,?)",
                                           (record_id, table, values.get("source_id"), values.get("url_hash"),
                                            values.get("original_url"), payload))
                                db.execute("INSERT OR IGNORE INTO historical_provenance VALUES (?,?,?)",
                                           (record_id, index, table))
                elif copy["role"] == "reduced_reference":
                    data = json.loads(path.read_bytes())
                    records = data.get("records") if isinstance(data, dict) else data
                    if not isinstance(records, list):
                        raise ValueError("Una referencia histórica no contiene registros")
                    for ordinal, value in enumerate(records):
                        record_id = digest(json_text([copy["sha256"], ordinal]).encode())
                        db.execute("INSERT OR IGNORE INTO reference_records VALUES (?,?,?,?)",
                                   (record_id, copy["sha256"], ordinal, json_text(value)))
                        db.execute("INSERT OR IGNORE INTO reference_provenance VALUES (?,?)", (record_id, index))

            db.execute("""
                INSERT INTO exact_urls
                SELECT url, MIN(url_valid), COUNT(*),
                       SUM(media_scope='live'), SUM(media_scope='vod')
                FROM appearances WHERE url <> '' GROUP BY url
            """)
            db.execute("""
                INSERT INTO historical_hash_candidates
                SELECT h.id, c.id FROM historical_records h
                JOIN historical_records c ON h.source_id=c.source_id AND h.url_hash=c.url_hash
                WHERE h.source_table='occurrences'
                  AND c.source_table IN ('entries','snapshot_attempt_entries')
                  AND h.url_hash <> '' AND c.original_url <> ''
            """)
            db.execute("""
                INSERT INTO appearance_historical_links
                SELECT a.id, h.id FROM appearances a
                JOIN historical_records h ON a.source_id=h.source_id AND a.url=h.original_url
                WHERE a.url <> '' AND h.source_table IN ('entries','snapshot_attempt_entries')
            """)
            summary = {
                "source_inputs": db.execute("SELECT COUNT(*) FROM source_inputs").fetchone()[0],
                "appearances": db.execute("SELECT COUNT(*) FROM appearances").fetchone()[0],
                "appearances_by_scope": dict(db.execute(
                    "SELECT media_scope,COUNT(*) FROM appearances GROUP BY media_scope")),
                "appearances_by_type": dict(db.execute(
                    "SELECT media_type,COUNT(*) FROM appearances GROUP BY media_type")),
                "vod_by_kind": dict(db.execute("SELECT kind,COUNT(*) FROM vod_details GROUP BY kind")),
                "invalid_or_missing_url": db.execute(
                    "SELECT COUNT(*) FROM appearances WHERE url_valid=0").fetchone()[0],
                "exact_distinct_urls": db.execute("SELECT COUNT(*) FROM exact_urls").fetchone()[0],
                "exact_duplicate_url_groups": db.execute(
                    "SELECT COUNT(*) FROM exact_urls WHERE occurrence_count>1").fetchone()[0],
                "historical_records": db.execute("SELECT COUNT(*) FROM historical_records").fetchone()[0],
                "historical_provenance_links": db.execute("SELECT COUNT(*) FROM historical_provenance").fetchone()[0],
                "historical_records_by_table": dict(db.execute(
                    "SELECT source_table,COUNT(*) FROM historical_records GROUP BY source_table")),
                "historical_hash_only": db.execute(
                    "SELECT COUNT(*) FROM historical_records WHERE source_table='occurrences' AND url_hash IS NOT NULL").fetchone()[0],
                "historical_hash_candidate_links": db.execute(
                    "SELECT COUNT(*) FROM historical_hash_candidates").fetchone()[0],
                "historical_hashes_without_candidate": db.execute(
                    "SELECT COUNT(*) FROM historical_records h WHERE h.source_table='occurrences' "
                    "AND NOT EXISTS (SELECT 1 FROM historical_hash_candidates c WHERE c.hash_record_id=h.id)").fetchone()[0],
                "appearance_historical_exact_url_links": db.execute(
                    "SELECT COUNT(*) FROM appearance_historical_links").fetchone()[0],
                "reference_records": db.execute("SELECT COUNT(*) FROM reference_records").fetchone()[0],
                "reference_provenance_links": db.execute("SELECT COUNT(*) FROM reference_provenance").fetchone()[0],
                "archived_files": db.execute("SELECT COUNT(*) FROM archived_files").fetchone()[0],
                "unavailable_sources": sorted(source for source, value in plan["sources"].items()
                                              if value["disposition"] == "unavailable"),
                "plan_sha256": hashlib.sha256(plan_bytes).hexdigest(),
                "capture_manifest_sha256": plan["capture_manifest_sha256"],
            }
            if summary["appearances"] != sum(counts["appearances_" + scope] for scope in ("live", "vod")):
                raise ValueError("Las apariciones importadas no concilian")
            if summary["appearances"] != db.execute(
                    "SELECT COALESCE(SUM(occurrence_count),0) FROM exact_urls").fetchone()[0] + db.execute(
                    "SELECT COUNT(*) FROM appearances WHERE url=''").fetchone()[0]:
                raise ValueError("La conciliación de URL exactas no coincide")
            db.execute("INSERT INTO metadata VALUES (?,?)", ("summary", json_text(summary)))
            db.execute("INSERT INTO metadata VALUES (?,?)", ("source_states", json_text(plan["sources"])))
            db.commit()
            if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise ValueError("La base importada no pasó integrity_check")
            if db.execute("PRAGMA foreign_key_check").fetchone() is not None:
                raise ValueError("La base importada tiene referencias inválidas")
        os.chmod(temporary, 0o600)
        os.replace(temporary, destination)
        write_manifest(summary_path, summary)
        return summary
    finally:
        if temporary.exists():
            temporary.unlink()
