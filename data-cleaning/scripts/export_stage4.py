#!/usr/bin/env python3
"""Exportación privada y conciliación aislada del inventario de M3UA."""

import argparse
from collections import Counter, defaultdict
from contextlib import closing
import csv
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import tempfile
import unicodedata

from clean import check_wal, digest, m3u_records, private_root
from classify_inventory import private_file, write_array, write_playlist
from import_inventory import json_text
from prepare_import import digest_file


TABLES = (
    "metadata", "source_inputs", "appearances", "vod_details", "exact_urls",
    "archived_files", "historical_records", "historical_provenance",
    "reference_records", "reference_provenance", "historical_hash_candidates",
    "appearance_historical_links", "stage3_groups", "stage3_members", "stage3_hash_candidates",
)
SCHEMA = "m3ua_cleaning_stage4_20270101"
SUBTYPES = {
    "movies": r"\b(?:movie|movies|film|films|filme|filmes|pelicula|peliculas|cinema|cine)\b",
    "series": r"\b(?:series|serie|seriado|seriados)\b",
    "kids_animation": r"\b(?:kids|kid|infantil|infantiles|animation|animacion|cartoon|cartoons|dibujos)\b",
    "music": r"\b(?:music|musica|musical)\b",
    "news": r"\b(?:news|noticias|noticia|noticiero|noticiario)\b",
}


def assessment(group):
    kind = group["type"]
    variants = group.get("metadata_variants", {})
    names = variants.get("name", [])
    groups = variants.get("group_name", [])
    declared = any(re.search(r"(?<!\d)24\s*(?:/|x|[- ])\s*7(?!\d)", value, re.I)
                   for value in names + groups)
    text = unicodedata.normalize("NFKD", " ".join(names + groups).casefold())
    text = "".join(c for c in text if not unicodedata.combining(c))
    subtypes = [name for name, pattern in SUBTYPES.items() if re.search(pattern, text)]
    return {
        "operational_status": "PENDING",
        "playback_verified": False,
        "activation_performed": False,
        "content_type": kind,
        "modality": ("linear_24_7_candidate" if kind == "tv" and declared else
                     "linear_unspecified" if kind == "tv" else
                     "radio" if kind == "radio" else
                     "on_demand" if kind == "vod" else "unclassified"),
        "modality_confidence": "provisional" if kind == "tv" and declared else "not_established",
        "modality_evidence": ["24_7_in_playlist_name_or_group"] if kind == "tv" and declared else [],
        "thematic_subtype_candidates": subtypes,
    }


def csv_safe(value):
    if value is None:
        return ""
    value = str(value)
    unsafe = value.startswith(("\t", "\r", "\n")) or value.lstrip(" \t\r\n").startswith(("=", "+", "-", "@"))
    return "'" + value if unsafe else value


def entry_reason(row, group):
    if row["destination"] == "structural_quarantine":
        return "invalid_or_missing_url", "recover_original_url_from_verified_sources"
    if row["destination"] != "classification_quarantine":
        return "playback_and_authorization_not_verified", "future_playback_and_authorization_review"
    status = group.get("deep_recovery_status") or "insufficient_evidence"
    observation = group.get("deep_recovery_observation") or {}
    reason = observation.get("reason") or status
    if status == "sensitive_or_invalid_destination_not_attempted":
        return status, "private_review_of_sensitive_address"
    if status in ("host_cooldown", "DNSDeferred", "HostDeferred", "interrupted_before_check"):
        return status, "resume_after_host_cooldown_or_dns_recovery"
    if status == "historical_check_not_repeated":
        observed = group.get("historical_observations") or []
        reason = "historical:" + (observed[-1].get("reason") or status) if observed else status
    observation = latest_observation(group)
    if observation.get("http_status") in (401, 403):
        return "authorization_required", "obtain_provider_authorization"
    if observation.get("http_status") in (404, 410):
        return "resource_not_found_or_removed", "preserve_identity_and_review_existing_alternatives"
    if observation.get("http_status") in (429, 503):
        return "server_rate_limit_or_unavailable", "resume_after_host_cooldown"
    if observation.get("reason") in ("TimeoutError", "gaierror", "DNSDeferred"):
        return observation["reason"], "retry_after_network_recovery_and_limits"
    if observation.get("reason") == "sensitive_or_invalid_destination_not_attempted":
        return "sensitive_or_invalid_redirect_not_attempted", "private_review_of_redirect"
    return reason, "review_existing_evidence_or_external_access"


def latest_observation(group):
    observations = list(group.get("historical_observations") or [])
    if group.get("deep_recovery_observation"):
        observations.append(group["deep_recovery_observation"])
    return max(observations, key=lambda item: item.get("checked_at") or "") if observations else {}


def write_vod_playlist(file, entries):
    with file.open("w", encoding="utf-8", newline="\n") as output:
        output.write("#EXTM3U\n")
        for entry in entries:
            attributes = (
                ("tvg-id", entry.get("identifier")),
                ("tvg-logo", entry.get("logo")),
                ("tvg-country", entry.get("country")),
                ("tvg-language", entry.get("language")),
                ("group-title", entry.get("group_name") or entry.get("group")),
            )
            fields = []
            for name, value in attributes:
                if value:
                    safe = str(value).replace('"', "'").replace("\r", " ").replace("\n", " ")
                    fields.append(f'{name}="{safe}"')
            title = str(entry.get("title") or entry.get("name") or "").replace("\r", " ").replace("\n", " ")
            output.write("#EXTINF:-1" + (" " + " ".join(fields) if fields else "") + "," + title + "\n")
            url = entry.get("url_original") or entry.get("url") or ""
            if url:
                output.write(url + "\n")
    file.chmod(0o600)


def write_json_table(file, db, table):
    file.write("[")
    first = True
    for row in db.execute(f'SELECT * FROM "{table}" ORDER BY rowid'):
        if not first:
            file.write(",")
        file.write(json_text(dict(row)))
        first = False
    file.write("]")


def create_exports(database, output, project, postgres_summary=None):
    database = private_file(Path(database).resolve())
    check_wal(database)
    output = private_root(Path(output), Path(project).resolve())
    if output == database.parent or output in database.parents or database.parent in output.parents:
        raise ValueError("La exportación debe estar separada de las entradas")
    target = output / "final"
    if target.exists() or target.is_symlink():
        raise ValueError("La exportación final ya existe")
    before = digest_file(database)
    postgres = None
    if postgres_summary is not None:
        postgres_path = private_file(Path(postgres_summary).resolve())
        postgres = json.loads(postgres_path.read_text(encoding="utf-8"))
        if (postgres.get("input_sha256") != before or postgres.get("public_grants") != 0
                or postgres.get("activation_performed") is not False
                or set(postgres.get("tables", {})) != set((*TABLES, "stage4_assessments"))):
            raise ValueError("La conciliación PostgreSQL no corresponde al inventario")
    with tempfile.TemporaryDirectory(prefix=".export-", dir=output) as temp:
        work = Path(temp)
        with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
            db.row_factory = sqlite3.Row
            if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok" or db.execute("PRAGMA foreign_key_check").fetchone():
                raise ValueError("El inventario no pasó la verificación de integridad")
            groups = {row["id"]: json.loads(row["metadata_json"])
                      for row in db.execute("SELECT id,metadata_json FROM stage3_groups")}
            imported_summary = json.loads(db.execute("SELECT value FROM metadata WHERE key='summary'").fetchone()[0])
            recovery_summary = json.loads(
                db.execute("SELECT value FROM metadata WHERE key='deep_recovery_summary'").fetchone()[0])
            assessments = {key: assessment(group) for key, group in groups.items()}
            alternatives_path = private_file(database.parent / "alternative_url_candidates.json")
            alternatives = json.loads(alternatives_path.read_text(encoding="utf-8"))
            candidates = defaultdict(list)
            for entry in alternatives:
                for item in entry["groups"]:
                    candidates[item["id"]].append({
                        "identifier": entry["identifier"], "scope": entry["scope"],
                        "other_group_ids": [other["id"] for other in entry["groups"] if other["id"] != item["id"]],
                        "merged": False,
                    })
            for identifier, group in groups.items():
                group["stage4_assessment"] = assessments[identifier]
                group["alternative_url_candidates"] = candidates.get(identifier, [])
            destinations = defaultdict(list)
            for group in groups.values():
                destinations[group["type"]].append(group)
            for kind, prefix in (("tv", "TV"), ("radio", "RADIO")):
                entries = sorted(destinations[kind], key=lambda item: (item["display"]["name"].casefold(), item["id"]))
                write_array(work / f"{prefix}_FINAL.json", entries)
                write_playlist(work / f"{prefix}_FINAL.m3u", entries)
            tv_entries = sorted(destinations["tv"],
                                key=lambda item: (item["display"]["name"].casefold(), item["id"]))
            tv_24_7_entries = [item for item in tv_entries
                               if assessments[item["id"]]["modality"] == "linear_24_7_candidate"]
            tv_traditional_entries = [item for item in tv_entries
                                      if assessments[item["id"]]["modality"] != "linear_24_7_candidate"]
            write_array(work / "TV.json", tv_traditional_entries)
            write_playlist(work / "TV.m3u", tv_traditional_entries)
            write_array(work / "TV_24_7.json", tv_24_7_entries)
            write_playlist(work / "TV_24_7.m3u", tv_24_7_entries)
            radio_entries = sorted(destinations["radio"],
                                   key=lambda item: (item["display"]["name"].casefold(), item["id"]))
            write_array(work / "RADIO.json", radio_entries)
            write_playlist(work / "RADIO.m3u", radio_entries)
            vod = []
            for row in db.execute("""
                SELECT v.*,m.group_id,a.source_id,a.source_sha256,a.ordinal,a.line_number,
                       a.url,a.identifier,a.name,a.group_name,a.country,a.language
                FROM vod_details v JOIN stage3_members m ON m.appearance_id=v.appearance_id
                JOIN appearances a ON a.id=v.appearance_id WHERE m.destination='vod'
                ORDER BY v.title COLLATE NOCASE,v.appearance_id
            """):
                item = dict(row)
                item["operational_status"] = "PENDING"
                item["modality"] = "on_demand"
                vod.append(item)
            write_array(work / "VOD_FINAL.json", vod)
            write_array(work / "VOD.json", vod)
            write_vod_playlist(work / "VOD.m3u", vod)
            fields = (
                "appearance_id", "group_id", "source_id", "source_sha256", "ordinal", "line_number",
                "name", "url_original", "url_sha256", "identifier", "logo", "country", "language", "group",
                "destination", "content_type", "modality", "thematic_subtype_candidates",
                "classification", "confidence", "operational_status", "reason", "next_action",
                "observation_checked_at", "http_status", "observed_availability", "observation_reason",
            )
            csv_names = ("INVENTARIO_FINAL.csv", "PENDIENTES_FINAL.csv", "CUARENTENA_FINAL.csv",
                         "INCIDENCIAS_FINAL.csv")
            with closing((work / csv_names[0]).open("w", encoding="utf-8", newline="")) as inventory, \
                 closing((work / csv_names[1]).open("w", encoding="utf-8", newline="")) as pending, \
                 closing((work / csv_names[2]).open("w", encoding="utf-8", newline="")) as quarantine, \
                 closing((work / csv_names[3]).open("w", encoding="utf-8", newline="")) as issues:
                writers = [csv.writer(handle, quoting=csv.QUOTE_ALL) for handle in
                           (inventory, pending, quarantine, issues)]
                for writer in writers:
                    writer.writerow(fields)
                for row in db.execute("""
                    SELECT a.*,m.group_id,m.destination,m.reason AS destination_reason
                    FROM appearances a JOIN stage3_members m ON m.appearance_id=a.id
                    ORDER BY a.source_id,a.source_sha256,a.ordinal
                """):
                    group = groups.get(row["group_id"])
                    reason, action = entry_reason(row, group)
                    category = assessments.get(row["group_id"], {})
                    observation = latest_observation(group) if group else {}
                    record = (
                        row["id"], row["group_id"], row["source_id"], row["source_sha256"],
                        row["ordinal"], row["line_number"], row["name"], row["url"],
                        digest(row["url"].encode()) if row["url"] else "", row["identifier"],
                        row["logo"], row["country"], row["language"], row["group_name"], row["destination"],
                        group["type"] if group else "unclassified", category.get("modality", "unclassified"),
                        json_text(category.get("thematic_subtype_candidates", [])),
                        group["classification"] if group else "pending", group["confidence"] if group else "low",
                        "PENDING", reason, action, observation.get("checked_at"), observation.get("http_status"),
                        observation.get("availability"), observation.get("reason"),
                    )
                    safe = [csv_safe(value) for value in record]
                    writers[0].writerow(safe)
                    writers[1].writerow(safe)
                    if row["destination"] in ("classification_quarantine", "structural_quarantine"):
                        writers[2].writerow(safe)
                        writers[3].writerow(safe)
                for row in db.execute("""
                    SELECT h.id,h.source_id,h.url_hash FROM historical_records h WHERE h.source_table='occurrences'
                    AND NOT EXISTS (SELECT 1 FROM historical_hash_candidates c WHERE c.hash_record_id=h.id)
                    AND NOT EXISTS (SELECT 1 FROM stage3_hash_candidates c WHERE c.historical_record_id=h.id)
                """):
                    record = [""] * len(fields)
                    for key, value in {
                        "appearance_id": row["id"], "source_id": row["source_id"], "url_sha256": row["url_hash"],
                        "operational_status": "PENDING", "reason": "historical_hash_without_url_candidate",
                        "next_action": "review_verified_historical_sources",
                    }.items():
                        record[fields.index(key)] = value
                    writers[3].writerow([csv_safe(value) for value in record])
                for source in imported_summary.get("unavailable_sources", []):
                    record = [""] * len(fields)
                    for key, value in {
                        "source_id": source, "operational_status": "PENDING",
                        "reason": "source_unavailable", "next_action": "review_external_source",
                    }.items():
                        record[fields.index(key)] = value
                    writers[3].writerow([csv_safe(value) for value in record])
            counts = Counter(item["modality"] for item in assessments.values())
            subtype_counts = Counter(
                subtype for item in assessments.values() if item["modality"] == "linear_24_7_candidate"
                for subtype in item["thematic_subtype_candidates"])
            summary = {
                "input_sha256": before, "appearances": db.execute("SELECT COUNT(*) FROM appearances").fetchone()[0],
                "groups_by_type": {key: len(value) for key, value in destinations.items()},
                "appearances_by_destination": dict(db.execute(
                    "SELECT destination,COUNT(*) FROM stage3_members GROUP BY destination")),
                "vod_appearances_by_kind": dict(db.execute("""
                    SELECT v.kind,COUNT(*) FROM vod_details v JOIN stage3_members m ON m.appearance_id=v.appearance_id
                    WHERE m.destination='vod' GROUP BY v.kind
                """)),
                "distinct_original_urls": db.execute("SELECT COUNT(*) FROM exact_urls").fetchone()[0],
                "alternative_identifier_candidate_sets": len(alternatives),
                "distinct_candidate_alternative_urls": len({item["url"] for entry in alternatives
                                                             for item in entry["groups"]}),
                "historical_hashes_without_candidate": db.execute("""
                    SELECT COUNT(*) FROM historical_records h WHERE h.source_table='occurrences'
                    AND NOT EXISTS (SELECT 1 FROM historical_hash_candidates c WHERE c.hash_record_id=h.id)
                    AND NOT EXISTS (SELECT 1 FROM stage3_hash_candidates c WHERE c.historical_record_id=h.id)
                """).fetchone()[0],
                "unavailable_sources": imported_summary.get("unavailable_sources", []),
                "deferred_network_checks": recovery_summary["pending_checks"],
                "modality_group_counts": dict(counts),
                "declared_24_7_subtype_candidate_counts_overlapping": dict(subtype_counts),
                "declared_24_7_candidates_without_thematic_clue": sum(
                    item["modality"] == "linear_24_7_candidate" and not item["thematic_subtype_candidates"]
                    for item in assessments.values()),
                "exact_export_group_counts": {
                    "TV": len(tv_traditional_entries),
                    "TV_24_7": len(tv_24_7_entries),
                    "RADIO": len(radio_entries),
                    "VOD": len(vod),
                },
                "operational_status": {"PENDING": db.execute("SELECT COUNT(*) FROM appearances").fetchone()[0],
                                       "ACTIVE": 0, "INACTIVE": 0},
                "playback_tests_executed": 0, "activation_performed": False,
                "csv_formula_protection": "apostrophe_prefix_for_dangerous_initial_characters",
                "completion": "not_closed_due_to_pending_verifications",
                "postgresql_reconciliation": ({"status": "verified", "schema": postgres["schema"]}
                                               if postgres else {"status": "not_verified"}),
            }
            if sum(summary["appearances_by_destination"].values()) != summary["appearances"]:
                raise ValueError("Las apariciones no concilian")
            with (work / "INVENTARIO_FINAL.json").open("w", encoding="utf-8") as file:
                file.write('{"summary":' + json_text(summary) + ',"tables":{')
                for index, table in enumerate(TABLES):
                    if index:
                        file.write(",")
                    file.write(json.dumps(table) + ":")
                    write_json_table(file, db, table)
                file.write('},"alternative_url_candidates":' + json_text(alternatives))
                file.write(',"stage4_assessments":' + json_text(assessments) + "}\n")
            (work / "RESUMEN_FINAL.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False) + "\n")
        check_wal(database)
        if digest_file(database) != before:
            raise ValueError("El inventario cambió durante la exportación")
        validate_exports(work, summary)
        for file in work.iterdir():
            file.chmod(0o600)
        os.rename(work, target)
    return summary


def validate_exports(directory, summary):
    master = json.loads((directory / "INVENTARIO_FINAL.json").read_text(encoding="utf-8"))
    appearance_ids = {row["id"] for row in master["tables"]["appearances"]}
    members = master["tables"]["stage3_members"]
    quarantine_ids = {row["appearance_id"] for row in members
                      if row["destination"] in ("classification_quarantine", "structural_quarantine")}
    if len(appearance_ids) != summary["appearances"] or {row["appearance_id"] for row in members} != appearance_ids:
        raise ValueError("El JSON maestro no concilia")
    for prefix, kind in (("TV", "tv"), ("RADIO", "radio")):
        items = json.loads((directory / f"{prefix}_FINAL.json").read_text(encoding="utf-8"))
        playlist = (directory / f"{prefix}_FINAL.m3u").read_bytes()
        parsed = m3u_records(playlist)
        urls = [item["url"] for item in items]
        if (not playlist.startswith(b"#EXTM3U\n") or any(row["malformed"] for row in parsed) or
                len(items) != summary["groups_by_type"].get(kind, 0) or len(urls) != len(set(urls)) or
                urls != [row["url"] for row in parsed]):
            raise ValueError("Las salidas M3U y JSON no concilian")
    exact_tv = json.loads((directory / "TV.json").read_text(encoding="utf-8"))
    exact_tv_24_7 = json.loads((directory / "TV_24_7.json").read_text(encoding="utf-8"))
    exact_radio = json.loads((directory / "RADIO.json").read_text(encoding="utf-8"))
    for name, items in (
        ("TV", exact_tv),
        ("TV_24_7", exact_tv_24_7),
        ("RADIO", exact_radio),
    ):
        playlist = (directory / f"{name}.m3u").read_bytes()
        parsed = m3u_records(playlist)
        urls = [item["url"] for item in items]
        if (not playlist.startswith(b"#EXTM3U\n") or any(row["malformed"] for row in parsed)
                or len(urls) != len(set(urls)) or urls != [row["url"] for row in parsed]):
            raise ValueError("Las cuatro listas exactas no concilian con sus JSON")
    vod = json.loads((directory / "VOD_FINAL.json").read_text(encoding="utf-8"))
    exact_vod = json.loads((directory / "VOD.json").read_text(encoding="utf-8"))
    vod_ids = {row["appearance_id"] for row in members if row["destination"] == "vod"}
    if {item["appearance_id"] for item in vod} != vod_ids or {item["appearance_id"] for item in exact_vod} != vod_ids:
        raise ValueError("La salida VOD no concilia")
    expected = {
        "INVENTARIO_FINAL.csv": summary["appearances"],
        "PENDIENTES_FINAL.csv": summary["appearances"],
        "CUARENTENA_FINAL.csv": summary["appearances_by_destination"].get("classification_quarantine", 0)
                                + summary["appearances_by_destination"].get("structural_quarantine", 0),
    }
    for name in (*expected, "INCIDENCIAS_FINAL.csv"):
        with (directory / name).open(encoding="utf-8", newline="") as file:
            reader = csv.reader(file, strict=True)
            header = next(reader)
            count = 0
            seen = set()
            for row in reader:
                if len(row) != len(header):
                    raise ValueError("Una fila CSV tiene un número inválido de campos")
                count += 1
                if name in expected:
                    seen.add(row[0])
            if name in expected and count != expected[name]:
                raise ValueError("Un CSV no concilia con el inventario")
            if name in ("INVENTARIO_FINAL.csv", "PENDIENTES_FINAL.csv") and seen != appearance_ids:
                raise ValueError("Un CSV no contiene todas las apariciones")
            if name == "CUARENTENA_FINAL.csv" and seen != quarantine_ids:
                raise ValueError("El CSV de cuarentena no concilia")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--project", required=True)
    parser.add_argument("--postgres-summary")
    args = parser.parse_args()
    print(json.dumps(create_exports(args.database, args.output, args.project, args.postgres_summary), sort_keys=True))


if __name__ == "__main__":
    main()
