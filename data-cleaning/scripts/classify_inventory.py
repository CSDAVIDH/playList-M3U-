#!/usr/bin/env python3
"""Clasificación privada por URL exacta usando únicamente evidencia histórica."""

from collections import Counter, defaultdict
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import tempfile

from clean import check_wal, digest, private_root, text
from consolidate_urls import comparison_url
from import_inventory import json_text
from prepare_import import digest_file, iter_verified_inputs
from recover import IMAGE_FORMATS, collect_candidates


def private_file(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError("Falta un archivo privado de entrada")
    info = path.stat()
    if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077:
        raise ValueError("Un archivo de entrada no es privado")
    return path


def technical_kind(result):
    streams = result.get("streams") or []
    formats = set((result.get("sample_format") or result.get("format") or "").split(","))
    mime = result.get("content_type") or ""
    video = (result.get("analysis_version", 1) >= 3
             and not mime.startswith("image/") and not IMAGE_FORMATS.intersection(formats)
             and any(s.get("codec_type") == "video" and not s.get("disposition", {}).get("attached_pic")
                     for s in streams))
    audio = (result.get("type") == "radio" and result.get("reason") == "audio_track_in_elementary_audio_stream"
             and not any(s.get("codec_type") == "video" and not s.get("disposition", {}).get("attached_pic")
                         for s in streams)
             and any(s.get("codec_type") == "audio" for s in streams)
             and (result.get("sample_format") or result.get("format")) in ("mp3", "aac"))
    manifest = (result.get("type") == "tv" and result.get("analysis_version", 1) >= 4
                and result.get("evidence_basis") == "manifest_declared_video_track")
    if video or manifest:
        return "tv"
    if audio:
        return "radio"
    return None


def classify_group(scope, rows, observations):
    if scope == "vod":
        return "vod", "source_scope", "medium", [], []
    declared = {row["media_type"] for row in rows if row["media_type"] in ("tv", "radio")}
    if any(item.get("basis") == "contradictory_metadata"
           for row in rows for item in json.loads(row["evidence_json"])):
        declared.update(("tv", "radio"))
    detected = {kind for obs in observations if (kind := technical_kind(obs))}
    conflicts = []
    if len(declared) > 1:
        conflicts.append("contradictory_playlist_metadata")
    if len(detected) > 1:
        conflicts.append("contradictory_technical_evidence")
        return "unclassified", "pending", "low", conflicts, sorted(detected)
    if detected:
        kind = next(iter(detected))
        if declared - {kind}:
            conflicts.append("technical_vs_playlist_metadata")
        return kind, "technical_evidence", "high", conflicts, sorted(detected)
    if len(declared) == 1:
        return next(iter(declared)), "provisional", "medium", conflicts, []
    return "unclassified", "pending", "low", conflicts, []


def prior_evidence(previous):
    previous = Path(previous).resolve()
    private_root(previous, Path(__file__).resolve().parents[2])
    groups_path = private_file(previous / "analysis/distinct_stream_urls.json")
    checks_path = private_file(previous / "checks.sqlite")
    check_wal(checks_path)
    groups = json.loads(groups_path.read_bytes())
    by_url = {}
    for group in groups:
        url = group.get("url")
        if not url:
            continue
        comparison, _ = comparison_url(url)
        if comparison is None or digest(comparison.encode()) != group["id"]:
            raise ValueError("La identificación de una comprobación anterior no coincide")
        if url in by_url and by_url[url] != group["id"]:
            raise ValueError("La URL histórica tiene comprobaciones contradictorias")
        by_url[url] = group["id"]
    checks = defaultdict(list)
    with closing(sqlite3.connect(checks_path.as_uri() + "?mode=ro", uri=True)) as db:
        if db.execute("PRAGMA quick_check").fetchone()[0] != "ok":
            raise ValueError("La base de evidencias anteriores no pasó quick_check")
        for table in ("checks", "manifest_reviews", "rate_limit_retries"):
            for identifier, serialized in db.execute(f"SELECT id,result FROM {table}"):
                result = json.loads(serialized)
                checks[identifier].append({"source_table": table, **result})
    check_wal(checks_path)
    return by_url, checks, {"groups_sha256": digest_file(groups_path), "checks_sha256": digest_file(checks_path)}


def recover_hash_candidates(db, source_root):
    missing = defaultdict(list)
    for identifier, url_hash in db.execute("""
        SELECT h.id,h.url_hash FROM historical_records h
        WHERE h.source_table='occurrences' AND h.url_hash IS NOT NULL AND h.url_hash <> ''
          AND NOT EXISTS (SELECT 1 FROM historical_hash_candidates c WHERE c.hash_record_id=h.id)
    """):
        missing[url_hash].append(identifier)
    if not missing:
        return 0
    candidates = defaultdict(set)
    for meta, body in iter_verified_inputs(source_root):
        collect_candidates(body, f"source:{meta['source_id']}:{meta['sha256']}", candidates)
    for identifier, url in db.execute("""
        SELECT id, original_url FROM historical_records
        WHERE original_url IS NOT NULL AND original_url <> ''
    """):
        collect_candidates(url, f"historical:{identifier}", candidates)
    for identifier, payload in db.execute("SELECT id,record_json FROM reference_records"):
        collect_candidates(json.loads(payload), f"reference:{identifier}", candidates)
    script = """
const crypto = require('crypto');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  const {urls, hashes} = JSON.parse(input);
  const wanted = new Set(hashes);
  const result = [];
  for (const original of urls) {
    try {
      const url = new URL(original);
      url.hash = '';
      const normalized = url.href;
      const hash = crypto.createHash('sha256').update(normalized).digest('hex');
      if (wanted.has(hash)) result.push({hash, original, normalized});
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
  }
  process.stdout.write(JSON.stringify(result));
});
"""
    try:
        process = subprocess.run(
            ["node", "-e", script],
            input=json_text({"urls": sorted(candidates), "hashes": sorted(missing)}).encode(),
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=120)
        matches = json.loads(process.stdout)
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError) as error:
        raise ValueError("No se pudieron contrastar los hashes históricos") from error
    for match in matches:
        for record_id in missing[match["hash"]]:
            db.execute("INSERT INTO stage3_hash_candidates VALUES (?,?,?,?,?)", (
                record_id, match["hash"], match["original"], match["normalized"],
                json_text(sorted(candidates[match["original"]]))))
    return len(matches)


def write_array(path, entries):
    with path.open("w", encoding="utf-8") as file:
        file.write("[\n")
        first = True
        for entry in entries:
            if not first:
                file.write(",\n")
            file.write(json.dumps(entry, ensure_ascii=False, sort_keys=True))
            first = False
        file.write("\n]\n")
    path.chmod(0o600)


def write_playlist(path, entries):
    with path.open("w", encoding="utf-8", newline="\n") as file:
        file.write("#EXTM3U\n")
        for entry in entries:
            attributes = dict(entry["presentation_attributes"])
            for attr, key in (("tvg-id", "identifier"), ("tvg-logo", "logo"),
                              ("tvg-country", "country"), ("tvg-language", "language"),
                              ("group-title", "group")):
                if entry["display"].get(key):
                    attributes[attr] = entry["display"][key]
            fields = []
            for attr, value in attributes.items():
                if value and re.fullmatch(r"[\w-]+", attr):
                    safe = str(value).replace('"', "'").replace("\r", " ").replace("\n", " ")
                    fields.append(f'{attr}="{safe}"')
            name = entry["display"]["name"].replace("\r", " ").replace("\n", " ")
            file.write("#EXTINF:-1" + (" " + " ".join(fields) if fields else "") + "," + name + "\n")
            for directive in entry["presentation_directives"]:
                if isinstance(directive, str) and directive.lstrip().startswith("#"):
                    file.write(directive.replace("\r", " ").replace("\n", " ") + "\n")
            file.write(entry["url"] + "\n")
    path.chmod(0o600)


def build(inventory, source_root, previous, output, project):
    inventory = private_file(Path(inventory).resolve())
    check_wal(inventory)
    output = private_root(Path(output), Path(project).resolve())
    source_root = private_root(Path(source_root), Path(project).resolve())
    previous = private_root(Path(previous), Path(project).resolve())
    if any(output == path or output in path.parents or path in output.parents
           for path in (source_root, previous, inventory.parent)):
        raise ValueError("La salida debe estar separada de las entradas")
    if any(output.iterdir()):
        raise ValueError("La salida debe ser un directorio privado vacío")
    by_url, checks, prior_hashes = prior_evidence(previous)
    before_hash = digest_file(inventory)
    plan_path = private_file(source_root / "import-plan.json")
    counts = Counter()
    with tempfile.TemporaryDirectory(prefix=".stage3-", dir=output) as temp:
        work = Path(temp)
        new_db = work / "classified.sqlite"
        with closing(sqlite3.connect(inventory.as_uri() + "?mode=ro", uri=True)) as original:
            if original.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise ValueError("El inventario de entrada no pasó integrity_check")
            saved_summary = original.execute("SELECT value FROM metadata WHERE key='summary'").fetchone()
            if saved_summary and json.loads(saved_summary[0]).get("plan_sha256") != digest_file(plan_path):
                raise ValueError("El índice de entrada no coincide con el inventario importado")
            with closing(sqlite3.connect(new_db)) as db:
                original.backup(db)
                db.execute("PRAGMA foreign_keys=ON")
                db.executescript("""
                    CREATE TABLE stage3_groups (
                        id TEXT PRIMARY KEY, media_scope TEXT NOT NULL, url TEXT NOT NULL,
                        comparison_url TEXT, media_type TEXT NOT NULL, classification TEXT NOT NULL,
                        confidence TEXT NOT NULL, playback_verification TEXT NOT NULL,
                        evidence_json TEXT NOT NULL, metadata_json TEXT NOT NULL,
                        UNIQUE(media_scope,url)
                    );
                    CREATE TABLE stage3_members (
                        appearance_id TEXT PRIMARY KEY REFERENCES appearances(id),
                        group_id TEXT REFERENCES stage3_groups(id), destination TEXT NOT NULL,
                        reason TEXT
                    );
                    CREATE TABLE stage3_hash_candidates (
                        historical_record_id TEXT NOT NULL REFERENCES historical_records(id),
                        url_hash TEXT NOT NULL, candidate_url TEXT NOT NULL,
                        normalized_url TEXT NOT NULL, origins_json TEXT NOT NULL,
                        PRIMARY KEY(historical_record_id,candidate_url)
                    );
                """)
                db.row_factory = sqlite3.Row
                grouped = defaultdict(list)
                for row in db.execute("SELECT * FROM appearances ORDER BY media_scope,url,source_id,source_sha256,ordinal"):
                    row = dict(row)
                    if not row["url_valid"]:
                        db.execute("INSERT INTO stage3_members VALUES (?,?,?,?)",
                                   (row["id"], None, "structural_quarantine", "invalid_or_missing_url"))
                        counts["structural_appearances"] += 1
                    else:
                        grouped[(row["media_scope"], row["url"])].append(row)
                destinations = defaultdict(list)
                fields = ("name", "identifier", "logo", "country", "language", "group_name")
                for (scope, url), rows in grouped.items():
                    observations = [
                        observation for observation in checks.get(by_url.get(url), [])
                        if observation.get("redirects")
                        and observation["redirects"][0].get("url_id") == digest(url.encode())
                    ] if scope == "live" else []
                    kind, classification, confidence, conflicts, technical = classify_group(scope, rows, observations)
                    destination = "classification_quarantine" if kind == "unclassified" else kind
                    variants = {field: sorted({row[field] for row in rows if row[field]}) for field in fields}
                    chosen = sorted(rows, key=lambda row: (-bool(row["name"]), -bool(row["logo"]),
                                                           row["source_id"], row["source_sha256"], row["ordinal"]))[0]
                    display = {field if field != "group_name" else "group": text(chosen[field]) for field in fields}
                    display["logo"] = chosen["logo"]
                    comparison, steps = comparison_url(url)
                    identifier = digest(json_text([scope, url]).encode())
                    group = {
                        "id": identifier, "url": url, "scope": scope, "type": kind,
                        "classification": classification, "confidence": confidence,
                        "playback_verification": "not_tested_in_stage",
                        "availability": "not_established_in_stage",
                        "comparison_url": comparison, "normalization_steps": steps,
                        "display": display, "metadata_variants": variants,
                        "presentation_attributes": json.loads(chosen["attributes_json"]),
                        "presentation_directives": json.loads(chosen["original_json"]).get("directives", []),
                        "metadata_conflicts": [field for field in fields if len(variants[field]) > 1],
                        "classification_conflicts": conflicts,
                        "technical_types_observed": technical,
                        "historical_observations": observations,
                        "occurrence_ids": [row["id"] for row in rows],
                        "sources": sorted({row["source_id"] for row in rows}),
                        "source_revisions": sorted({(row["source_id"], row["source_sha256"]) for row in rows}),
                        "structural_warnings": sum(bool(row["malformed"]) for row in rows),
                    }
                    db.execute("INSERT INTO stage3_groups VALUES (?,?,?,?,?,?,?,?,?,?)", (
                        identifier, scope, url, comparison, kind, classification, confidence,
                        "not_tested_in_stage", json_text(observations), json_text(group)))
                    for row in rows:
                        db.execute("INSERT INTO stage3_members VALUES (?,?,?,?)", (
                            row["id"], identifier, destination,
                            "insufficient_or_conflicting_evidence" if destination == "classification_quarantine" else None))
                    destinations[destination].append(group)
                    counts[destination + "_groups"] += 1
                    counts[destination + "_appearances"] += len(rows)
                    if observations:
                        counts["groups_with_historical_observations"] += 1
                normalizations = defaultdict(list)
                alternatives = defaultdict(list)
                for destination_groups in destinations.values():
                    for group in destination_groups:
                        if group["comparison_url"] is not None:
                            normalizations[(group["scope"], group["comparison_url"])].append(group)
                        for identifier in group["metadata_variants"]["identifier"]:
                            alternatives[(group["scope"], identifier.casefold())].append(group)
                normalized_matches = [
                    {"scope": key[0], "comparison_url": key[1],
                     "groups": [{"id": group["id"], "url": group["url"]} for group in groups],
                     "merged": False}
                    for key, groups in sorted(normalizations.items())
                    if len({group["url"] for group in groups}) > 1
                ]
                alternative_candidates = [
                    {"scope": key[0], "identifier": key[1],
                     "groups": [{"id": group["id"], "url": group["url"]} for group in groups],
                     "merged": False}
                    for key, groups in sorted(alternatives.items())
                    if len({group["url"] for group in groups}) > 1
                ]
                counts["normalized_match_groups_not_merged"] = len(normalized_matches)
                counts["alternative_identifier_candidates_not_merged"] = len(alternative_candidates)
                recovered = recover_hash_candidates(db, source_root)
                counts["hash_candidate_urls_found"] = recovered
                counts["hash_only_records_still_without_candidate"] = db.execute("""
                    SELECT COUNT(*) FROM historical_records h WHERE h.source_table='occurrences'
                    AND NOT EXISTS (SELECT 1 FROM historical_hash_candidates c WHERE c.hash_record_id=h.id)
                    AND NOT EXISTS (SELECT 1 FROM stage3_hash_candidates c WHERE c.historical_record_id=h.id)
                """).fetchone()[0]
                total = db.execute("SELECT COUNT(*) FROM appearances").fetchone()[0]
                if db.execute("SELECT COUNT(*) FROM stage3_members").fetchone()[0] != total:
                    raise ValueError("Las apariciones no concilian con sus destinos")
                if sum(counts[name + "_appearances"] for name in
                       ("tv", "radio", "vod", "classification_quarantine")) + counts["structural_appearances"] != total:
                    raise ValueError("Los destinos no suman el inventario original")
                db.execute("CREATE INDEX stage3_comparison ON stage3_groups(comparison_url)")
                summary = {
                    **dict(sorted(counts.items())), "appearances": total,
                    "input_inventory_sha256": before_hash, "historical_evidence_sha256": prior_hashes,
                    "playback_tests_executed": 0, "activation_performed": False,
                    "exact_url_identity": True,
                }
                db.execute("INSERT INTO metadata VALUES ('stage3_summary',?)", (json_text(summary),))
                db.commit()
                if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok" or db.execute("PRAGMA foreign_key_check").fetchone():
                    raise ValueError("La salida no pasó las verificaciones de integridad")
                structural = [dict(row) for row in db.execute("""
                    SELECT a.id,a.source_id,a.source_sha256,a.ordinal,a.line_number,a.url,a.name,
                           a.original_json,m.reason FROM stage3_members m
                    JOIN appearances a ON a.id=m.appearance_id WHERE m.destination='structural_quarantine'
                """)]
                unresolved_hashes = [dict(row) for row in db.execute("""
                    SELECT h.id,h.source_id,h.url_hash,h.record_json FROM historical_records h
                    WHERE h.source_table='occurrences'
                    AND NOT EXISTS (SELECT 1 FROM historical_hash_candidates c WHERE c.hash_record_id=h.id)
                    AND NOT EXISTS (SELECT 1 FROM stage3_hash_candidates c WHERE c.historical_record_id=h.id)
                """)]
                hash_candidates = [dict(row) for row in db.execute("SELECT * FROM stage3_hash_candidates")]
        check_wal(inventory)
        if digest_file(inventory) != before_hash:
            raise ValueError("El inventario de entrada cambió durante el procesamiento")
        check_wal(previous / "checks.sqlite")
        if digest_file(previous / "checks.sqlite") != prior_hashes.get("checks_sha256"):
            raise ValueError("La evidencia histórica cambió durante el procesamiento")
        if digest_file(previous / "analysis/distinct_stream_urls.json") != prior_hashes.get("groups_sha256"):
            raise ValueError("El índice de URL históricas cambió durante el procesamiento")
        for key in ("tv", "radio", "vod", "classification_quarantine"):
            destinations[key].sort(key=lambda value: (value["display"]["name"].casefold(), value["id"]))
            write_array(work / f"{key}.json", destinations[key])
            if key in ("tv", "radio"):
                write_playlist(work / f"{key}.m3u", destinations[key])
        write_array(work / "structural_quarantine.json", structural)
        write_array(work / "normalized_url_matches.json", normalized_matches)
        write_array(work / "alternative_url_candidates.json", alternative_candidates)
        write_array(work / "unresolved_historical_hashes.json", unresolved_hashes)
        write_array(work / "historical_hash_candidates.json", hash_candidates)
        with (work / "summary.json").open("w", encoding="utf-8") as file:
            json.dump(summary, file, ensure_ascii=False, sort_keys=True, indent=2)
            file.write("\n")
        for file in work.iterdir():
            file.chmod(0o600)
            os.replace(file, output / file.name)
    return summary
