#!/usr/bin/env python3
"""Reclasifica resultados ya guardados sin repetir peticiones de red."""

import argparse
from collections import Counter, defaultdict
from contextlib import closing
import csv
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import tempfile
import unicodedata
from urllib.parse import parse_qsl, unquote, urlencode, urlsplit, urlunsplit

from clean import SENSITIVE, digest, valid_url
from classify_inventory import technical_kind, write_array, write_playlist
import quarantine_recovery as recovery
import recover


OLD_REPORTS = (
    "CUARENTENA_HTTP_RESULTADOS.json",
    "CUARENTENA_RECUPERACION_NO_RESUELTA.csv",
    "CUARENTENA_RECUPERACION_RESUMEN.json",
    "quarantine_recovery/checkpoint.sqlite",
)
HTTP_RESULTS = "CUARENTENA_HTTP_RESULTADOS.json"
PREVIOUS_SUMMARY = "CUARENTENA_RECUPERACION_RESUMEN.json"
UNRESOLVED = "CUARENTENA_RECUPERACION_NO_RESUELTA.csv"
TV_TOKEN = re.compile(r"(?<!\w)(?:tv|television|televisao)(?!\w)", re.I)
RADIO_TOKEN = re.compile(r"(?<!\w)radio(?!\w)", re.I)
RESOLUTION_TOKEN = re.compile(
    r"(?<!\d)(?:144|240|288|360|480|540|576|600|640|720|768|900|960|1080|1440|2160)p(?!\d)",
    re.I,
)
HD_TOKEN = re.compile(r"(?<!\w)(?:fhd|uhd|hd)(?!\w)", re.I)
HLS_MIMES = {"application/vnd.apple.mpegurl", "application/x-mpegurl"}
SECURITY_REPORTS = (
    "CUARENTENA_HTTP200_ANALISIS_REVISION.json",
    "CUARENTENA_HTTP206_ANALISIS_REVISION.json",
    "CUARENTENA_URL_NO_INTENTADAS_SEGURIDAD_REVISION.csv",
    "CUARENTENA_RECUPERACION_NO_RESUELTA_REVISION.csv",
    "CUARENTENA_RECUPERACION_REVISION_RESUMEN.json",
    "CUARENTENA_RECUPERACION_REVISION_SHA256.txt",
)


def _normalize(value):
    value = unicodedata.normalize("NFKD", str(value or "").casefold())
    return "".join(char for char in value if not unicodedata.combining(char))


def _response_mime(result):
    hops = result.get("redirects") or []
    return (hops[-1].get("content_type") or "").lower() if hops else ""


def _channel_metadata(rows):
    return bool(rows) and all(row["source_scope"] == "live" and row["media_scope"] == "live"
                              for row in rows)


def infer_saved_type(group, rows, result):
    base_kind, base_reason, base_evidence = recovery.infer_type(group, rows)
    if base_reason in ("conflicting_technical_evidence", "conflicting_playlist_metadata",
                       "conflicting_types_for_exact_url"):
        return None, base_reason, sorted(set(base_evidence))
    if base_reason == "technical_evidence" and base_kind:
        return base_kind, base_reason, sorted(set(base_evidence))

    names = [row["name"] for row in rows]
    groups = [row["group_name"] for row in rows]
    all_text = [_normalize(value) for value in (*names, *groups)]
    explicit_tv = any(TV_TOKEN.search(value) for value in all_text)
    explicit_radio = any(RADIO_TOKEN.search(value) for value in all_text)
    resolution = any(RESOLUTION_TOKEN.search(value) for value in names)
    hd_label = any(HD_TOKEN.search(value) for value in names)
    live_channel = _channel_metadata(rows)
    mime = _response_mime(result)
    video_mime = mime.startswith("video/")
    audio_mime = mime.startswith("audio/")

    signals = set(base_evidence)
    declared = {base_kind} if base_kind in ("tv", "radio") else set()
    if live_channel:
        signals.add("source_scope_live")
    if explicit_tv:
        declared.add("tv")
        signals.add("explicit_tv_or_television_name_or_group")
    if explicit_radio:
        declared.add("radio")
        signals.add("explicit_radio_name_or_group")
    if video_mime and live_channel:
        declared.add("tv")
        signals.add("live_source_with_video_content_type")
    if audio_mime and live_channel:
        declared.add("radio")
        signals.add("live_source_with_audio_content_type")
    if (resolution or hd_label) and live_channel:
        signals.add("resolution_or_hd_label")
        if not explicit_radio:
            declared.add("tv")

    if explicit_radio and video_mime:
        declared.update(("tv", "radio"))
        signals.add("conflicting_radio_label_and_video_content_type")
    if len(declared) > 1:
        return None, "conflicting_type_evidence", sorted(signals)
    if declared:
        kind = next(iter(declared))
        return kind, "combined_playlist_and_resource_evidence", sorted(signals)
    return None, "insufficient_type_evidence", sorted(signals)


def _resource_kind(mime):
    if mime == "text/html":
        return "html_document"
    if mime in HLS_MIMES:
        return "hls_manifest_response"
    if mime.startswith("video/"):
        return "video_content_type_response"
    if mime.startswith("audio/"):
        return "audio_content_type_response"
    if mime == "application/octet-stream":
        return "opaque_content_type_response"
    return "http_200_type_unidentified"


def _mask_url(url):
    if not valid_url(url):
        return "[invalid URL]"
    try:
        parsed = urlsplit(url)
    except ValueError:
        return "[invalid URL]"
    hostname = parsed.hostname or ""
    if SENSITIVE.search(hostname):
        hostname = "[REDACTED_HOST]"
    if parsed.port:
        hostname = f"{hostname}:{parsed.port}"
    path_parts = []
    for part in parsed.path.split("/"):
        if part and (SENSITIVE.search(part) or recover.TOKEN_PATH.search(f"/{part}/")):
            path_parts.append("[REDACTED]")
        else:
            path_parts.append(part)
    query = ""
    if parsed.query:
        keys = [key for key, _ in parse_qsl(parsed.query, keep_blank_values=True)]
        query = urlencode([(key if not SENSITIVE.search(key) else "REDACTED", "REDACTED")
                           for key in keys]) or "[REDACTED]"
    fragment = "[REDACTED]" if parsed.fragment else ""
    return urlunsplit((parsed.scheme, hostname, "/".join(path_parts), query, fragment))


def safety_reasons(url):
    if not valid_url(url):
        return ["invalid_or_non_http_url"]
    parsed = urlsplit(url)
    host = parsed.hostname or ""
    path = unquote(parsed.path)
    reasons = []
    if parsed.username or parsed.password:
        reasons.append("userinfo_credentials_present")
    if parsed.query:
        reasons.append("query_parameters_present")
    if parsed.fragment:
        reasons.append("fragment_present")
    if re.search(r"(?:^|/)live(?:/|$)", path, re.I):
        reasons.append("sensitive_live_route")
    if re.search(r"(?:^|/)user(?:/|$)", path, re.I):
        reasons.append("sensitive_user_route")
    if SENSITIVE.search(path) and not any(
            reason in reasons for reason in ("sensitive_live_route", "sensitive_user_route")):
        reasons.append("sensitive_keyword_in_path")
    if SENSITIVE.search(host):
        reasons.append("sensitive_keyword_in_hostname")
    if recover.TOKEN_PATH.search(path):
        reasons.append("long_token_like_path_segment")
    return reasons or ["guard_rejected_for_unclassified_reason"]


def _read_saved_state(database, final_dir, checkpoint_path):
    groups, members = recovery._read_groups(database)
    appearances = sum(len(rows) for rows in members.values())
    if appearances != 22086 or len(groups) != 10580:
        raise ValueError("El inventario no coincide con las 22.086 apariciones y 10.580 grupos")
    input_hash = recovery._input_hash(groups, members)
    checkpoint_path = Path(checkpoint_path)
    if checkpoint_path.is_symlink():
        raise ValueError("El checkpoint no puede ser un enlace simbólico")
    checkpoint_path = checkpoint_path.resolve(strict=True)
    if not checkpoint_path.is_relative_to(final_dir.resolve(strict=True)):
        raise ValueError("El checkpoint esperado debe permanecer dentro de delivery/final")
    with closing(sqlite3.connect(checkpoint_path.as_uri() + "?mode=ro", uri=True)) as db:
        if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise ValueError("El checkpoint no pasó integrity_check")
        saved = db.execute("SELECT value FROM metadata WHERE key='input_hash'").fetchone()
        if not saved or saved[0] != input_hash:
            raise ValueError("El checkpoint no corresponde a esta cuarentena")
        checks = {}
        for url_id, url, serialized in db.execute("SELECT url_id,url,result FROM http_checks"):
            if digest(url.encode()) != url_id:
                raise ValueError("El identificador de URL del checkpoint no concilia")
            checks[url] = json.loads(serialized)
        if len(checks) != 10580:
            raise ValueError("El checkpoint no contiene las 10.580 URLs esperadas")

    raw_results = json.loads((final_dir / HTTP_RESULTS).read_text(encoding="utf-8"))
    results = {item["url"]: item for item in raw_results}
    if len(results) != 10580 or set(results) != set(checks):
        raise ValueError("El JSON guardado y el checkpoint no cubren las mismas URLs")
    for url, item in results.items():
        saved_result = checks[url]
        if (item["result"].get("http_status") != saved_result.get("http_status")
                or item["result"].get("checked_at") != saved_result.get("checked_at")):
            raise ValueError("El JSON y el checkpoint contienen resultados distintos")
    return groups, members, results, input_hash


def _load_metadata(database, appearance_ids):
    source_inputs = {}
    history = defaultdict(dict)
    references = defaultdict(list)
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        for row in db.execute("SELECT source_id,sha256,scope,data_json FROM source_inputs"):
            source_inputs[(row["source_id"], row["sha256"])] = json.loads(row["data_json"])
        ref_records = [dict(row) for row in db.execute(
            "SELECT id,file_sha256,ordinal,record_json FROM reference_records")]
        for row in ref_records:
            record = json.loads(row["record_json"])
            keys = {str(record.get(key, "")).casefold() for key in ("id", "epgId") if record.get(key)}
            metadata = record.get("metadata")
            if isinstance(metadata, dict):
                keys.update(str(metadata[key]).casefold() for key in ("tvg-id", "tvg_id", "id")
                            if metadata.get(key))
            for key in keys:
                references[key].append({
                    "reference_record_id": row["id"], "type": record.get("type"),
                    "file_sha256": row["file_sha256"], "ordinal": row["ordinal"],
                })

        ids = sorted(appearance_ids)
        for offset in range(0, len(ids), 500):
            batch = ids[offset:offset + 500]
            placeholders = ",".join("?" for _ in batch)
            query = f"""
                SELECT l.appearance_id,h.id,h.source_table,h.source_id,h.url_hash,h.record_json,
                       p.copy_index,p.source_table AS provenance_table
                FROM appearance_historical_links l
                JOIN historical_records h ON h.id=l.historical_record_id
                LEFT JOIN historical_provenance p ON p.record_id=h.id
                WHERE l.appearance_id IN ({placeholders})
                ORDER BY l.appearance_id,h.id,p.copy_index
            """
            for row in db.execute(query, batch):
                record = json.loads(row["record_json"])
                item = history[row["appearance_id"]].setdefault(row["id"], {
                    "historical_record_id": row["id"],
                    "source_table": row["source_table"],
                    "source_id": row["source_id"],
                    "url_hash": row["url_hash"],
                    "original_name": record.get("name"),
                    "original_group": record.get("group_name"),
                    "original_tvg_id": record.get("tvg_id"),
                    "provenance_copies": [],
                })
                if row["copy_index"] is not None:
                    provenance = {
                        "copy_index": row["copy_index"],
                        "source_table": row["provenance_table"],
                    }
                    if provenance not in item["provenance_copies"]:
                        item["provenance_copies"].append(provenance)
    return source_inputs, history, references


def _sanitize_metadata(value):
    if isinstance(value, dict):
        return {key: _sanitize_metadata(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_sanitize_metadata(item) for item in value]
    if isinstance(value, str) and value.startswith(("http://", "https://")):
        return value if recover.safe_network_url(value) else _mask_url(value)
    return value


def _appearance_detail(row, source_inputs, history, references):
    source = source_inputs.get((row["source_id"], row["source_sha256"]), {})
    attrs = json.loads(row["attributes_json"])
    reference_matches = []
    for key in {row["identifier"].casefold(), str(attrs.get("tvg-id", "")).casefold()} - {""}:
        reference_matches.extend(references.get(key, []))
    unique_refs = {item["reference_record_id"]: item for item in reference_matches}
    return {
        "appearance_id": row["id"],
        "original": {
            "name": row["name"],
            "group": row["group_name"],
            "identifier": row["identifier"],
            "logo": _mask_url(row["logo"]) if row["logo"].startswith(("http://", "https://")) else row["logo"],
            "country": row["country"],
            "language": row["language"],
            "attributes": _sanitize_metadata(attrs),
            "source_scope": row["source_scope"],
            "media_scope": row["media_scope"],
        },
        "provenance": {
            "source_id": row["source_id"],
            "source_sha256": row["source_sha256"],
            "ordinal": row["ordinal"],
            "line_number": row["line_number"],
            "source_files": source.get("files", []),
        },
        "historical_exact_url_records": sorted(
            history.get(row["id"], {}).values(),
            key=lambda item: (item["source_table"], item["historical_record_id"])),
        "exact_reference_identifier_matches": sorted(
            unique_refs.values(), key=lambda item: item["reference_record_id"]),
    }


def _http_chain(result):
    return [{
        key: hop.get(key)
        for key in ("http_status", "content_type", "content_length", "content_range",
                    "sample_bytes", "duration_ms")
    } for hop in result.get("redirects") or []]


def _review_200_item(item, groups, members, results, source_inputs, history, references):
    url = item["url"]
    http_result = item["result"]
    mime = _response_mime(http_result)
    group_reviews = []
    details = []
    for group_info in item["groups"]:
        identifier = group_info["group_id"]
        group = groups[identifier]
        rows = members[identifier]
        kind, reason, evidence = infer_saved_type(group, rows, http_result)
        group_reviews.append((identifier, kind, reason, evidence))
        for row in rows:
            details.append(_appearance_detail(row, source_inputs, history, references))
    kinds = {kind for _, kind, _, _ in group_reviews if kind}
    if len(kinds) > 1:
        final_kind = None
        type_reason = "conflicting_type_evidence_for_exact_url"
    else:
        final_kind = next(iter(kinds), None)
        type_reason = next((reason for _, kind, reason, _ in group_reviews if kind), None)
        if not final_kind:
            type_reason = next((reason for _, _, reason, _ in group_reviews), "insufficient_type_evidence")
    resource = _resource_kind(mime)
    eligible = bool(
        final_kind in ("tv", "radio")
        and http_result.get("http_status") == 200
        and resource != "html_document"
        and recover.safe_network_url(url)
    )
    if eligible:
        export_decision = "eligible_for_addition"
    elif resource == "html_document":
        export_decision = "not_added_http_200_html_not_stream"
    elif not recover.safe_network_url(url):
        export_decision = "not_added_safety_guard_blocks_original_url"
    elif not final_kind:
        export_decision = "not_added_type_evidence_insufficient_or_conflicting"
    else:
        export_decision = "not_added_http_acceptance_not_met"
    return {
        "url": url if recover.safe_network_url(url) else _mask_url(url),
        "url_sha256": digest(url.encode()),
        "http_status": http_result.get("http_status"),
        "http_checked_at": http_result.get("checked_at"),
        "content_type": mime or None,
        "resource_apparent_type": resource,
        "response_hops": _http_chain(http_result),
        "type_candidate": final_kind,
        "type_evidence_reason": type_reason,
        "type_evidence": sorted({signal for _, _, _, signals in group_reviews for signal in signals}),
        "group_decisions": [{
            "group_id": identifier, "type_candidate": kind, "decision_reason": reason,
            "type_evidence": evidence,
        } for identifier, kind, reason, evidence in group_reviews],
        "appearance_count": len(details),
        "appearances": details,
        "export_decision": export_decision,
        "playback_confirmed": False,
    }


def _observations(group):
    return recovery.observations_for(group)


def _hls_206_state(group, result):
    observations = _observations(group)
    formats = sorted({str(item.get("format") or item.get("sample_format"))
                       for item in observations if item.get("format") or item.get("sample_format")})
    reasons = sorted({str(item.get("reason")) for item in observations if item.get("reason")})
    streams = [stream for item in observations for stream in item.get("streams", [])]
    video_tracks = [
        stream for stream in streams
        if stream.get("codec_type") == "video" and not stream.get("disposition", {}).get("attached_pic")
    ]
    audio_tracks = [stream for stream in streams if stream.get("codec_type") == "audio"]
    hop = (result.get("redirects") or [{}])[-1]
    mime = (hop.get("content_type") or "").lower()
    content_range = hop.get("content_range")
    sample_bytes = hop.get("sample_bytes")
    match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+|\*)", content_range or "")
    range_valid = bool(match and int(match.group(1)) <= int(match.group(2))
                       and (match.group(3) == "*" or int(match.group(2)) < int(match.group(3))))
    complete = bool(
        match and match.group(1) == "0" and match.group(3).isdecimal()
        and int(match.group(2)) + 1 == int(match.group(3))
        and sample_bytes == int(match.group(3)))
    parsed_hls = "hls" in formats
    if mime == "text/html":
        validity = "partial_html_response_not_multimedia"
    elif mime in HLS_MIMES and parsed_hls and complete:
        validity = "complete_hls_manifest_recognized_segments_not_confirmed"
    elif mime in HLS_MIMES and parsed_hls:
        validity = "hls_manifest_format_seen_partial_or_incomplete_range"
    elif mime in HLS_MIMES and range_valid and (sample_bytes or 0) > 0:
        validity = "hls_content_type_and_partial_bytes_structure_unconfirmed"
    elif mime.startswith(("video/", "audio/")) and range_valid and (sample_bytes or 0) > 0:
        validity = "partial_multimedia_content_type_tracks_not_confirmed"
    else:
        validity = "partial_http_response_media_type_unconfirmed"
    return {
        "content_type": mime or None,
        "content_range": content_range,
        "sample_bytes": sample_bytes,
        "range_header_valid": range_valid,
        "range_covers_full_resource": complete,
        "historical_formats": formats,
        "historical_reasons": reasons,
        "hls_format_recognized_in_history": parsed_hls,
        "historical_video_track_count": len(video_tracks),
        "historical_audio_track_count": len(audio_tracks),
        "historical_audio_codecs": sorted({str(stream.get("codec_name")) for stream in audio_tracks}),
        "resource_assessment": validity,
        "playback_confirmed": False,
    }


def _safety_csv_row(url, item, groups, members, source_inputs, history, references, blocked_alternates):
    reasons = safety_reasons(url)
    appearances = []
    for group_info in item["groups"]:
        identifier = group_info["group_id"]
        for row in members[identifier]:
            detail = _appearance_detail(row, source_inputs, history, references)
            appearances.append(detail)
    return {
        "url_sha256": digest(url.encode()),
        "url_redacted": _mask_url(url),
        "protection_reasons": json.dumps(reasons, ensure_ascii=False),
        "appearance_count": len(appearances),
        "appearance_ids": json.dumps([row["appearance_id"] for row in appearances], ensure_ascii=False),
        "original_names": json.dumps(sorted({row["original"]["name"] for row in appearances}), ensure_ascii=False),
        "original_groups": json.dumps(sorted({row["original"]["group"] for row in appearances}), ensure_ascii=False),
        "source_revisions": json.dumps(sorted({
            (row["provenance"]["source_id"], row["provenance"]["source_sha256"])
            for row in appearances
        }), ensure_ascii=False),
        "exact_historical_records": sum(len(row["historical_exact_url_records"]) for row in appearances),
        "exact_reference_matches": sum(len(row["exact_reference_identifier_matches"]) for row in appearances),
        "safe_historical_alternative_candidates": blocked_alternates.get(url, 0),
    }


def _safe_write_json(path, data):
    if path.exists() or path.is_symlink():
        raise ValueError(f"No se sobrescribe un resultado anterior: {path.name}")
    path.write_text(json.dumps(data, ensure_ascii=False, sort_keys=True, indent=2) + "\n",
                    encoding="utf-8")
    path.chmod(0o644)


def _render_csv(path, fieldnames, rows):
    if path.exists() or path.is_symlink():
        raise ValueError(f"No se sobrescribe un resultado anterior: {path.name}")
    with path.open("w", encoding="utf-8", newline="") as file:
        writer = csv.DictWriter(file, fieldnames=fieldnames, quoting=csv.QUOTE_ALL)
        writer.writeheader()
        writer.writerows(rows)
    path.chmod(0o644)


def _historical_alternative_counts(database, appearance_ids, members):
    linked_ids = set()
    record_appearances = defaultdict(set)
    appearance_to_url = {}
    for group_id, rows in members.items():
        for row in rows:
            if row["id"] in appearance_ids:
                appearance_to_url[row["id"]] = row["url"]
    counts = defaultdict(int)
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
        for offset in range(0, len(appearance_ids), 500):
            batch = sorted(appearance_ids)[offset:offset + 500]
            if not batch:
                continue
            placeholders = ",".join("?" for _ in batch)
            for row in db.execute(f"""
                    SELECT l.appearance_id,l.historical_record_id
                    FROM appearance_historical_links l
                    WHERE l.appearance_id IN ({placeholders})
            """, batch):
                linked_ids.add(row[1])
                record_appearances[row[1]].add(row[0])
        ids = sorted(linked_ids)
        for offset in range(0, len(ids), 500):
            batch = ids[offset:offset + 500]
            placeholders = ",".join("?" for _ in batch)
            for historical_id, url in db.execute(f"""
                    SELECT c.historical_record_id,c.candidate_url FROM stage3_hash_candidates c
                    WHERE c.historical_record_id IN ({placeholders})
            """, batch):
                if url and recover.safe_network_url(url):
                    for appearance_id in record_appearances[historical_id]:
                        counts[appearance_to_url[appearance_id]] += 1
            for historical_id, url in db.execute(f"""
                    SELECT hc.hash_record_id,candidate.original_url
                    FROM historical_hash_candidates hc
                    JOIN historical_records candidate ON candidate.id=hc.candidate_record_id
                    WHERE hc.hash_record_id IN ({placeholders})
            """, batch):
                if url and recover.safe_network_url(url):
                    for appearance_id in record_appearances[historical_id]:
                        counts[appearance_to_url[appearance_id]] += 1
    return counts, len(linked_ids)


def _archive_old_lists(final_dir, temp_dir):
    backup_names = {
        "TV.json": "TV.before.json",
        "TV.m3u": "TV.before.m3u",
        "RADIO.json": "RADIO.before.json",
        "RADIO.m3u": "RADIO.before.m3u",
    }
    backup_dir = final_dir / "quarantine_recovery" / "revision_previous"
    backup_dir.mkdir(parents=True, exist_ok=True)
    for source_name, backup_name in backup_names.items():
        if (final_dir / source_name).is_symlink():
            raise ValueError(f"No se sigue un enlace simbólico de exportación: {source_name}")
        destination = backup_dir / backup_name
        if destination.exists() or destination.is_symlink():
            raise ValueError(f"El respaldo previo ya existe: {destination.name}")
        shutil.copy2(final_dir / source_name, temp_dir / backup_name)
    return backup_dir, backup_names


def _remove_recovered_from_unresolved(source, destination, recovered_ids):
    with source.open(encoding="utf-8", newline="") as file:
        reader = csv.DictReader(file)
        fields = reader.fieldnames
        rows = [row for row in reader if row.get("appearance_id") not in recovered_ids]
    _render_csv(destination, fields, rows)
    return len(rows)


def _validate_revised_exports(final_dir, additions, untouched_hashes):
    for kind, (json_name, m3u_name, group_title) in recovery.OUTPUTS.items():
        entries = json.loads((final_dir / json_name).read_text(encoding="utf-8"))
        playlist = (final_dir / m3u_name).read_bytes()
        parsed = recovery.m3u_records(playlist)
        urls = [entry["url"] for entry in entries]
        if (not playlist.startswith(b"#EXTM3U\n") or any(row["malformed"] for row in parsed)
                or len(urls) != len(set(urls)) or urls != [row["url"] for row in parsed]):
            raise ValueError(f"{json_name} y {m3u_name} no concilian")
        new_urls = {entry["url"] for entry in additions[kind]}
        if any(row["group"] != group_title for row in parsed if row["url"] in new_urls):
            raise ValueError(f"Un registro nuevo no tiene el grupo exclusivo {group_title}")
    for name, old_hash in untouched_hashes.items():
        if hashlib.sha256((final_dir / name).read_bytes()).hexdigest() != old_hash:
            raise ValueError(f"Se modificó fuera de alcance {name}")
    return {
        "tv_total": len(json.loads((final_dir / "TV.json").read_text(encoding="utf-8"))),
        "radio_total": len(json.loads((final_dir / "RADIO.json").read_text(encoding="utf-8"))),
    }


def review_saved_results(database, final_dir, checkpoint_path, apply=False):
    database = Path(database).resolve(strict=True)
    final_dir = Path(final_dir)
    if final_dir.is_symlink() or not final_dir.is_dir():
        raise ValueError("La carpeta final debe existir y no ser un enlace simbólico")
    final_dir = final_dir.resolve(strict=True)
    checkpoint_path = Path(checkpoint_path)
    if checkpoint_path.is_symlink():
        raise ValueError("El checkpoint no puede ser un enlace simbólico")
    groups, members, results, input_hash = _read_saved_state(
        database, final_dir, checkpoint_path)
    old_files = {
        name: hashlib.sha256((final_dir / name).read_bytes()).hexdigest()
        for name in OLD_REPORTS
    }
    previous_summary = json.loads((final_dir / PREVIOUS_SUMMARY).read_text(encoding="utf-8"))
    rows_by_id = {row["id"]: row for rows in members.values() for row in rows}
    all_appearance_ids = set(rows_by_id)
    source_inputs, history, references = _load_metadata(database, all_appearance_ids)

    old_tv = json.loads((final_dir / recovery.OUTPUTS["tv"][0]).read_text(encoding="utf-8"))
    old_radio = json.loads((final_dir / recovery.OUTPUTS["radio"][0]).read_text(encoding="utf-8"))
    entries = {"tv": old_tv, "radio": old_radio}
    existing_urls = {kind: {entry["url"] for entry in value} for kind, value in entries.items()}
    untouched_hashes = {
        name: hashlib.sha256((final_dir / name).read_bytes()).hexdigest()
        for name in recovery.UNTOUCHED
    }
    details_200 = []
    details_206 = []
    added_ids = set()
    additions = {"tv": [], "radio": []}
    export_decisions = Counter()
    type_counts_200 = Counter()
    type_counts_206 = Counter()
    resource_counts_200 = Counter()
    resource_counts_206 = Counter()

    for url, item in sorted(results.items()):
        status = item["result"].get("http_status")
        if status not in (200, 206):
            continue
        if status == 200:
            reviewed = _review_200_item(
                item, groups, members, results, source_inputs, history, references)
            type_counts_200[reviewed["type_candidate"] or "unclassified"] += 1
            resource_counts_200[reviewed["resource_apparent_type"]] += 1
            decision = reviewed["export_decision"]
            if decision == "eligible_for_addition":
                kind = reviewed["type_candidate"]
                group_infos = item["groups"]
                if url in existing_urls[kind]:
                    reviewed["export_decision"] = "not_added_exact_url_already_exported"
                elif url in existing_urls["radio" if kind == "tv" else "tv"]:
                    reviewed["export_decision"] = "not_added_exact_url_type_conflict"
                else:
                    group_info = group_infos[0]
                    identifier = group_info["group_id"]
                    group = groups[identifier]
                    rows = members[identifier]
                    _, basis, evidence = infer_saved_type(group, rows, item["result"])
                    entry = recovery._recovery_entry(
                        group, rows, kind, (basis, basis, evidence), item["result"])
                    entry["quarantine_recovery"]["classification_method"] = (
                        "combined_original_name_live_scope_and_saved_http_metadata")
                    entry["quarantine_recovery"]["resource_apparent_type"] = (
                        reviewed["resource_apparent_type"])
                    additions[kind].append(entry)
                    existing_urls[kind].add(url)
                    added_ids.update(row["id"] for row in rows)
                    reviewed["export_decision"] = f"added_to_{kind}"
            export_decisions[reviewed["export_decision"]] += 1
            details_200.append(reviewed)
        else:
            for group_info in item["groups"]:
                identifier = group_info["group_id"]
                group = groups[identifier]
                rows = members[identifier]
                kind, reason, evidence = infer_saved_type(group, rows, item["result"])
                state = _hls_206_state(group, item["result"])
                type_counts_206[kind or "unclassified"] += 1
                resource_counts_206[state["resource_assessment"]] += 1
                appearance_details = [
                    _appearance_detail(row, source_inputs, history, references) for row in rows
                ]
                details_206.append({
                    "url": url if recover.safe_network_url(url) else _mask_url(url),
                    "url_sha256": digest(url.encode()),
                    "http_status": 206,
                    "http_checked_at": item["result"].get("checked_at"),
                    "type_candidate": kind,
                    "type_evidence_reason": reason,
                    "type_evidence": evidence,
                    "partial_content": state,
                    "appearances": appearance_details,
                    "export_decision": "not_added_http_206_requires_independent_media_confirmation",
                })

    blocked_items = [
        item for item in results.values()
        if item["result"].get("http_status") is None
        and item["result"].get("reason") == "sensitive_or_invalid_destination_not_attempted"
        and not recover.safe_network_url(item["url"])
    ]
    blocked_appearance_ids = {
        aid for item in blocked_items for group_info in item["groups"]
        for aid in group_info["appearance_ids"]
    }
    blocked_alternates, linked_historical_ids = _historical_alternative_counts(
        database, blocked_appearance_ids, members)
    guard_counts = Counter()
    primary_guard_counts = Counter()
    blocked_rows = []
    for item in blocked_items:
        row = _safety_csv_row(
            item["url"], item, groups, members, source_inputs, history, references,
            blocked_alternates)
        reasons = json.loads(row["protection_reasons"])
        for reason in set(reasons):
            guard_counts[reason] += 1
        priority = ("invalid_or_non_http_url", "userinfo_credentials_present",
                    "query_parameters_present", "fragment_present", "sensitive_live_route",
                    "sensitive_user_route", "sensitive_keyword_in_path",
                    "sensitive_keyword_in_hostname", "long_token_like_path_segment")
        primary_guard_counts[next((reason for reason in priority if reason in reasons),
                                  "guard_rejected_for_unclassified_reason")] += 1
        blocked_rows.append(row)

    old_unresolved_path = final_dir / UNRESOLVED
    with old_unresolved_path.open(encoding="utf-8", newline="") as file:
        old_unresolved_rows = sum(1 for _ in csv.DictReader(file))
    blocked_history_appearance_count = sum(
        bool(history.get(appearance_id)) for appearance_id in blocked_appearance_ids)
    current_unresolved = old_unresolved_rows - len(added_ids)
    report_specs = [
        "CUARENTENA_HTTP200_ANALISIS_REVISION.json",
        "CUARENTENA_HTTP206_ANALISIS_REVISION.json",
        "CUARENTENA_URL_NO_INTENTADAS_SEGURIDAD_REVISION.csv",
        "CUARENTENA_RECUPERACION_NO_RESUELTA_REVISION.csv",
        "CUARENTENA_RECUPERACION_REVISION_RESUMEN.json",
        "CUARENTENA_RECUPERACION_REVISION_SHA256.txt",
    ]
    for name in report_specs:
        if (final_dir / name).exists() or (final_dir / name).is_symlink():
            raise ValueError(f"No se sobrescribe un resultado previo: {name}")

    summary = {
        "input_inventory_appearances": 48761,
        "classification_quarantine_appearances_reviewed": 22086,
        "classification_quarantine_unique_urls": 10580,
        "previous_export_totals": {
            "tv": len(old_tv), "radio": len(old_radio),
            "previous_new_tv_entries": previous_summary.get("new_tv_entries"),
            "previous_new_radio_entries": previous_summary.get("new_radio_entries"),
        },
        "http_200_review": {
            "unique_urls_individually_reviewed": len(details_200),
            "appearances_with_metadata_reviewed": sum(item["appearance_count"] for item in details_200),
            "type_candidates_by_type": dict(sorted(type_counts_200.items())),
            "resource_types": dict(sorted(resource_counts_200.items())),
            "export_decisions": dict(sorted(export_decisions.items())),
            "new_tv_entries": len(additions["tv"]),
            "new_tv_appearances": sum(len(entry["quarantine_recovery"]["source_appearance_ids"])
                                      for entry in additions["tv"]),
            "new_radio_entries": len(additions["radio"]),
            "new_radio_appearances": sum(len(entry["quarantine_recovery"]["source_appearance_ids"])
                                         for entry in additions["radio"]),
        },
        "http_206_review": {
            "unique_urls_individually_reviewed": len(details_206),
            "type_candidates_by_type": dict(sorted(type_counts_206.items())),
            "resource_assessments": dict(sorted(resource_counts_206.items())),
            "exported_from_206": 0,
            "reason": "Partial responses are retained as non-failures; no track-level media confirmation was established.",
        },
        "security_guard_review": {
            "unique_urls_not_attempted": len(blocked_items),
            "appearance_count": len(blocked_appearance_ids),
            "overlapping_guard_reasons": dict(sorted(guard_counts.items())),
            "exclusive_primary_guard_reason": dict(sorted(primary_guard_counts.items())),
            "appearance_ids_with_exact_historical_link": blocked_history_appearance_count,
            "unique_historical_records_linked": linked_historical_ids,
            "safe_historical_alternative_candidates": sum(blocked_alternates.values()),
            "network_requests_for_blocked_urls": 0,
        },
        "updated_export_totals": {
            "tv": len(old_tv) + len(additions["tv"]),
            "radio": len(old_radio) + len(additions["radio"]),
        },
        "current_unresolved_appearance_rows": current_unresolved,
        "new_http_requests": 0,
        "previous_results_preserved": old_files,
        "playback_confirmed": False,
        "outputs": {
            "http_200_analysis_json": str(final_dir / "CUARENTENA_HTTP200_ANALISIS_REVISION.json"),
            "http_206_analysis_json": str(final_dir / "CUARENTENA_HTTP206_ANALISIS_REVISION.json"),
            "security_blocked_urls_csv": str(final_dir / "CUARENTENA_URL_NO_INTENTADAS_SEGURIDAD_REVISION.csv"),
            "current_unresolved_csv": str(final_dir / "CUARENTENA_RECUPERACION_NO_RESUELTA_REVISION.csv"),
            "summary_json": str(final_dir / "CUARENTENA_RECUPERACION_REVISION_RESUMEN.json"),
            "checkpoint_sqlite": str(Path(checkpoint_path).resolve()),
        },
    }

    if not apply:
        return summary

    with tempfile.TemporaryDirectory(prefix=".quarantine-revision-", dir=final_dir) as temporary:
        temp_dir = Path(temporary)
        backup_dir, backup_names = _archive_old_lists(final_dir, temp_dir)
        for kind in recovery.OUTPUTS:
            entries[kind].extend(additions[kind])
            entries[kind].sort(key=lambda entry: (entry["display"]["name"].casefold(), entry["id"]))
        for kind, (json_name, m3u_name, _) in recovery.OUTPUTS.items():
            write_array(temp_dir / json_name, entries[kind])
            write_playlist(temp_dir / m3u_name, entries[kind])

        _safe_write_json(temp_dir / report_specs[0], details_200)
        _safe_write_json(temp_dir / report_specs[1], details_206)
        _render_csv(temp_dir / report_specs[2], list(blocked_rows[0]) if blocked_rows else [
            "url_sha256", "url_redacted", "protection_reasons", "appearance_count",
            "appearance_ids", "original_names", "original_groups", "source_revisions",
            "exact_historical_records", "exact_reference_matches",
            "safe_historical_alternative_candidates",
        ], blocked_rows)
        unresolved_fields = None
        with old_unresolved_path.open(encoding="utf-8", newline="") as file:
            reader = csv.DictReader(file)
            unresolved_fields = reader.fieldnames
            unresolved_rows = [row for row in reader if row.get("appearance_id") not in added_ids]
        _render_csv(temp_dir / report_specs[3], unresolved_fields, unresolved_rows)

        summary["current_unresolved_appearance_rows"] = len(unresolved_rows)
        for name, old_hash in old_files.items():
            if hashlib.sha256((final_dir / name).read_bytes()).hexdigest() != old_hash:
                raise ValueError(f"Se sobrescribió un resultado histórico: {name}")
        updated_totals = _validate_revised_exports(final_dir, additions, untouched_hashes) if not any(additions.values()) else None
        if any(additions.values()):
            for kind, (json_name, m3u_name, _) in recovery.OUTPUTS.items():
                temp_json = json.loads((temp_dir / json_name).read_text(encoding="utf-8"))
                temp_playlist = recovery.m3u_records((temp_dir / m3u_name).read_bytes())
                if ([entry["url"] for entry in temp_json] != [row["url"] for row in temp_playlist]
                        or any(row["malformed"] for row in temp_playlist)):
                    raise ValueError(f"La exportación temporal {kind} no concilia")
            updated_totals = {
                "tv_total": len(entries["tv"]),
                "radio_total": len(entries["radio"]),
            }
        summary["updated_export_totals"] = {
            "tv": updated_totals["tv_total"], "radio": updated_totals["radio_total"],
        }
        summary["outputs"]["previous_exports_backup"] = str(backup_dir)
        _safe_write_json(temp_dir / report_specs[4], summary)

        manifest_files = [
            temp_dir / recovery.OUTPUTS["tv"][0], temp_dir / recovery.OUTPUTS["tv"][1],
            temp_dir / recovery.OUTPUTS["radio"][0], temp_dir / recovery.OUTPUTS["radio"][1],
            *(temp_dir / name for name in report_specs[:5]),
        ]
        manifest = "".join(
            f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.name}\n"
            for path in manifest_files)
        (temp_dir / report_specs[5]).write_text(manifest, encoding="utf-8")
        (temp_dir / report_specs[5]).chmod(0o644)

        for source_name, backup_name in backup_names.items():
            os.replace(temp_dir / backup_name, backup_dir / backup_name)
        for kind, (json_name, m3u_name, _) in recovery.OUTPUTS.items():
            os.replace(temp_dir / json_name, final_dir / json_name)
            os.replace(temp_dir / m3u_name, final_dir / m3u_name)
        for name in report_specs:
            os.replace(temp_dir / name, final_dir / name)

    _validate_revised_exports(final_dir, additions, untouched_hashes)
    for name, old_hash in old_files.items():
        if hashlib.sha256((final_dir / name).read_bytes()).hexdigest() != old_hash:
            raise ValueError(f"Se modificó un resultado histórico: {name}")
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", required=True, help="Inventario SQLite conciliado, solo lectura")
    parser.add_argument("--final", required=True, help="Carpeta delivery/final")
    parser.add_argument("--checkpoint", required=True, help="Checkpoint anterior, solo lectura")
    parser.add_argument("--apply", action="store_true", help="Actualizar listas y guardar análisis versionado")
    args = parser.parse_args()
    summary = review_saved_results(args.database, args.final, args.checkpoint, args.apply)
    print(json.dumps(summary, ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
