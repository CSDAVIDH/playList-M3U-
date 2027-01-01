#!/usr/bin/env python3
"""Inventario y preparación local, sin acceso a red ni modificación de fuentes."""

import argparse
from collections import Counter, defaultdict
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import stat
import sys
import unicodedata
from urllib.parse import urlsplit


SKIP = {".git", ".next", "node_modules", "data-cleaning", "__pycache__"}
EXTENSIONS = {".m3u", ".m3u8", ".json", ".sqlite", ".sqlite3", ".db", ".db3"}
ATTR = re.compile(r'([\w-]+)\s*=\s*(?:"([^"]*)"|\'([^\']*)\')')
SENSITIVE = re.compile(r"(?:token|auth|pass|secret|credential|api[_-]?key|session|signature|/live/|/user/)", re.I)
CONFIG_PATH = Path(__file__).resolve().parents[1] / "config" / "classification.json"
CONFIG = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))


def digest(data):
    return hashlib.sha256(data).hexdigest()


def text(value):
    return " ".join(unicodedata.normalize("NFC", str(value or "")).split())


def valid_url(url):
    if not url or re.search(r"\s|[\x00-\x1f\x7f]", url):
        return False
    try:
        parsed = urlsplit(url)
        return parsed.scheme.lower() in ("http", "https") and bool(parsed.hostname) and (
            parsed.port is None or 0 < parsed.port < 65536
        )
    except ValueError:
        return False


def sensitive_url(url):
    try:
        parsed = urlsplit(url)
        return bool(parsed.username or parsed.password or parsed.query or parsed.fragment or SENSITIVE.search(parsed.path))
    except ValueError:
        return True


def url_analysis(url):
    try:
        parsed = urlsplit(url)
        return {"scheme": parsed.scheme.lower() or None, "host": parsed.hostname,
                "extension": Path(parsed.path.lower()).suffix or None,
                "has_query": bool(parsed.query), "has_fragment": bool(parsed.fragment),
                "sensitive": sensitive_url(url)}
    except ValueError:
        return {"scheme": None, "host": None, "extension": None, "has_query": False,
                "has_fragment": False, "sensitive": True}


def split_info(info):
    quoted = None
    for i, char in enumerate(info):
        if char in "\"'":
            quoted = None if quoted == char else char if quoted is None else quoted
        elif char == "," and quoted is None:
            return info[:i], info[i + 1:]
    return info, ""


def m3u_records(content):
    data = content.decode("utf-8-sig", errors="replace")
    pending = None
    extras = []
    records = []

    def add(info, address, lines, malformed=False, line_number=None):
        header, name = split_info(info or "")
        attrs = {m.group(1).lower(): m.group(2) if m.group(2) is not None else m.group(3)
                 for m in ATTR.finditer(header)}
        records.append({
            "name": name, "url": address, "identifier": attrs.get("tvg-id", ""),
            "logo": attrs.get("tvg-logo", ""), "group": attrs.get("group-title", ""),
            "language": attrs.get("tvg-language", ""), "country": attrs.get("tvg-country", ""),
            "attributes": attrs, "original": {"extinf": info, "url": address, "directives": lines},
            "malformed": malformed, "line_number": line_number,
        })

    pending_line = None
    for line_number, raw in enumerate(data.splitlines(), 1):
        line = raw.strip()
        if line.upper().startswith("#EXTINF"):
            if pending is not None:
                add(pending, "", extras, True, pending_line)
            pending, extras = raw, []
            pending_line = line_number
        elif not line:
            continue
        elif line.startswith("#"):
            if pending is not None:
                extras.append(raw)
        else:
            add(pending, raw, extras, pending is None, pending_line if pending is not None else line_number)
            pending, extras = None, []
            pending_line = None
    if pending is not None:
        add(pending, "", extras, True, pending_line)
    return records


def json_records(content):
    value = json.loads(content.decode("utf-8-sig"))
    if isinstance(value, dict):
        if str(value.get("type", "")).lower() in ("movie", "movies", "series", "vod"):
            return None
        value = value.get("records", value.get("channels"))
    if not isinstance(value, list):
        return None
    if value and not any(isinstance(item, dict) and any(
        key in item for key in ("url", "streamUrl", "name", "originalName")
    ) for item in value):
        return None
    result = []
    for item in value:
        raw = item if isinstance(item, dict) else {}
        attrs = {}
        if isinstance(raw.get("type"), str):
            attrs["type"] = raw["type"]
        result.append({
            "name": raw.get("name") or raw.get("originalName") or "",
            "url": raw.get("streamUrl") or raw.get("url") or "",
            "identifier": raw.get("epgId") or raw.get("tvgId") or "",
            "logo": raw.get("logo") or "", "group": raw.get("category") or raw.get("groupTitle") or "",
            "language": raw.get("language") or "", "country": raw.get("country") or "",
            "attributes": attrs, "original": item, "malformed": not isinstance(item, dict),
            "record_id": raw.get("id"),
        })
    return result


def classification_kinds(source, group, attributes):
    kinds = set()
    if source in CONFIG["dedicated_radio_sources"]:
        kinds.add("radio")
    if source in CONFIG["dedicated_tv_sources"]:
        kinds.add("tv")
    if str(attributes.get("radio", "")).strip().lower() == "true":
        kinds.add("radio")
    for key in ("type", "media-type", "tvg-type"):
        value = text(attributes.get(key)).lower()
        if value in ("tv", "television", "televisión"):
            kinds.add("tv")
        elif value == "radio":
            kinds.add("radio")
    group = unicodedata.normalize("NFKD", text(group).lower())
    group = "".join(c for c in group if not unicodedata.combining(c))
    if re.search(r"(?:^|[^a-z0-9])(?:radio|radios|emisoras)(?:$|[^a-z0-9])", group):
        kinds.add("radio")
    if re.search(r"(?:^|[^a-z0-9])(?:tv|television|televisao)(?:$|[^a-z0-9])", group):
        kinds.add("tv")
    return kinds


def classify(source, group, attributes):
    kinds = classification_kinds(source, group, attributes)
    return next(iter(kinds)) if len(kinds) == 1 else "unclassified"


def assessment(source, group, attributes, url, technical=None, name=""):
    """Treat URL patterns and playlist metadata as hypotheses, never track proof."""
    signals = []
    declared = classify(source, group, attributes)
    if declared != "unclassified":
        signals.append({"kind": declared, "basis": "playlist_metadata_or_dedicated_source"})
    elif len(classification_kinds(source, group, attributes)) > 1:
        signals.append({"kind": None, "basis": "contradictory_metadata"})
    try:
        parts = urlsplit(url)
        extension = Path(parts.path.lower()).suffix
        host = parts.hostname or ""
        radio_endpoint = bool(re.search(r"(?:^|[.\-])(?:radio|icecast|shoutcast)(?:[.\-]|$)", host, re.I) or
                              re.search(r"(?:^|/)radio(?:/|[._-])", parts.path, re.I))
    except ValueError:
        extension = ""
        radio_endpoint = False
    if extension in CONFIG["audio_extensions"]:
        signals.append({"kind": "radio", "basis": "audio_extension_unconfirmed"})
    elif extension in CONFIG["video_extensions"]:
        signals.append({"kind": "tv", "basis": "video_container_unconfirmed"})
    elif extension in CONFIG["manifest_extensions"]:
        signals.append({"kind": None, "basis": "manifest_extension_not_media_type"})
    if re.search(r"(?:^|[^\w])radio(?:$|[^\w])", name, re.I) and (
        radio_endpoint or extension in CONFIG["audio_extensions"]
    ):
        signals.append({"kind": "radio", "basis": "radio_name_and_endpoint_or_audio_extension"})
    evidence = technical or {}
    if evidence.get("video_tracks", 0) > 0:
        signals.append({"kind": "tv", "basis": "verified_video_track"})
        return "tv", "confirmed", "high", "verified", signals
    if evidence.get("audio_tracks", 0) > 0 and evidence.get("video_tracks") == 0 and evidence.get("tracks_complete") is True:
        signals.append({"kind": "radio", "basis": "verified_audio_only_tracks"})
        return "radio", "confirmed", "high", "verified", signals
    kinds = {item["kind"] for item in signals if item["kind"]}
    if len(kinds) == 1 and (declared != "unclassified" or any(
        signal["basis"] == "radio_name_and_endpoint_or_audio_extension" for signal in signals
    )) and len(classification_kinds(source, group, attributes)) <= 1:
        return next(iter(kinds)), "provisional", "medium", "pending", signals
    signals.append({"kind": None, "basis": "insufficient_or_conflicting_evidence"})
    return "unclassified", "provisional", "low", "pending", signals


def stored_checks(files):
    """Load prior checks only on exact URL; no inferred tracks or status."""
    result = defaultdict(list)
    for file in files:
        if Path(file["path"]).name != "source-audit-phase5.sqlite" or file["role"] != "sqlite":
            continue
        with closing(sqlite3.connect(Path(file["path"]).as_uri() + "?mode=ro", uri=True)) as db:
            db.execute("PRAGMA query_only=ON")
            tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            for table, field in (("stream_checks", "normalized_url"), ("phase62_stream_attempts", "original_url")):
                if table not in tables:
                    continue
                for url, checked, outcome, error, status, accessible, fmt, manifest, segment, requests in db.execute(
                    f"SELECT {field},checked_at,outcome,error,status,accessible,format_identified,"
                    f"manifest_valid,segment_accessible,requests FROM {table}"
                ):
                    events = json.loads(requests)
                    mime = events[0].get("mime") if events and isinstance(events[0], dict) else None
                    result[url].append({"checked_at": checked, "outcome": outcome, "error": error, "http_status": status,
                                        "accessible": bool(accessible), "format_identified": bool(fmt),
                                        "manifest_valid": bool(manifest), "segment_accessible": bool(segment),
                                        "content_type": mime, "source_table": table,
                                        "format": "hls" if manifest else None,
                                        "audio_tracks": None, "video_tracks": None})
    return {url: max(checks, key=lambda x: (x["checked_at"], x["source_table"]))
            for url, checks in result.items()}


def availability(check):
    if not check:
        return "not_verifiable"
    if check["http_status"] in (401, 403):
        return "authorization_required"
    if check["accessible"] and check["format_identified"] and check["outcome"] == "technical_media":
        return "available"
    if check["http_status"] is None and check["outcome"] == "technical_failure":
        return "no_response"
    return "not_verifiable"


def discover(project, history):
    found = []
    for root in [project] + ([history] if history else []):
        if not root.is_dir():
            raise ValueError(f"Directorio no disponible: {root}")
        for directory, dirs, files in os.walk(root, followlinks=False):
            dirs[:] = sorted(d for d in dirs if d not in SKIP and not Path(directory, d).is_symlink())
            for name in sorted(files):
                path = Path(directory, name)
                if path.is_symlink() or (path.suffix.lower() not in EXTENSIONS and
                                         not name.lower().endswith((".m3u.bak", ".m3u8.bak"))):
                    continue
                found.append(path.resolve())
    return sorted(set(found), key=str)


def private_root(output, project):
    output = output.resolve()
    if output == project or project in output.parents:
        raise ValueError("Las salidas deben estar fuera del proyecto.")
    if not output.is_dir() or output.stat().st_uid != os.getuid() or stat.S_IMODE(output.stat().st_mode) & 0o077:
        raise ValueError("El directorio de salida debe existir, ser privado y pertenecer al usuario.")
    return output


def check_wal(path):
    wal = Path(str(path) + "-wal")
    if wal.exists() and wal.stat().st_size:
        raise ValueError(f"La base tiene WAL pendiente; crea una copia consistente antes de procesarla: {path}")


def snapshot_lists(path, all_versions=False):
    uri = path.as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as db:
        db.execute("PRAGMA query_only=ON")
        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if not {"snapshots", "snapshot_attempts", "sources"}.issubset(tables):
            raise ValueError("La base seleccionada no contiene las capturas esperadas.")
        sources = {r[0]: {"name": r[1], "country": r[2]} for r in db.execute("SELECT id,name,country FROM sources")}
        choices = defaultdict(list)
        issues = Counter()
        inventory = []
        for table in ("snapshots", "snapshot_attempts"):
            for source, checked, outcome, expected, body, count in db.execute(
                f"SELECT source_id,checked_at,outcome,content_hash,body,parsed_entries FROM {table}"
            ):
                inventory.append({"table": table, "source": source, "checked_at": checked, "outcome": outcome,
                                  "sha256": expected, "size": len(body) if body else 0, "entries": count,
                                  "hash_valid": bool(body and expected and digest(body) == expected)})
                if outcome not in ("valid", "manual_reference") or not body or not expected:
                    issues[f"{table}:{outcome}"] += 1
                    if not body or b"#EXTINF" not in body.upper() or (expected and digest(body) != expected):
                        continue
                    expected = digest(body)
                if digest(body) != expected:
                    issues[f"{table}:hash_invalido"] += 1
                    continue
                choices[source].append((checked, expected, body, count, table))
        lists = []
        for source in sorted(choices):
            unique = {}
            for item in choices[source]:
                if item[1] not in unique or item[0] > unique[item[1]][0]:
                    unique[item[1]] = item
            selected = sorted(unique.values(), key=lambda item: (item[0], item[1], item[4]))
            for checked, sha, body, count, table in selected if all_versions else selected[-1:]:
                lists.append({"source": source, "source_name": sources.get(source, {}).get("name", source),
                              "country": sources.get(source, {}).get("country") or "",
                              "snapshot": checked, "sha256": sha, "body": body, "expected": count,
                              "origin": f"{path}#{table}/{source}/{checked}"})
        inventory.sort(key=lambda item: (item["source"], item["checked_at"], item["table"]))
        return lists, dict(sorted(issues.items())), inventory


def historical_sources(files):
    results = []
    fields = ("id", "name", "kind", "scope", "enabled", "country", "outcome", "status",
              "format", "content_hash", "entries", "valid_entries", "invalid_entries", "unique_urls")
    for file in files:
        if file["role"] != "sqlite":
            continue
        path = Path(file["path"])
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
            db.execute("PRAGMA query_only=ON")
            if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sources'").fetchone():
                continue
            available = {row[1] for row in db.execute("PRAGMA table_info(sources)")}
            selected = [field for field in fields if field in available]
            if not selected:
                continue
            for values in db.execute("SELECT " + ",".join(selected) + " FROM sources"):
                results.append({"database": str(path), "fields": dict(zip(selected, values))})
    return results


def reduced_references(files):
    """Keep legacy catalogs isolated from classification and reconciliation."""
    groups = {}
    for file in files:
        if file["role"] != "reduced_reference":
            continue
        sha = file["sha256"]
        if sha not in groups:
            data = json.loads(Path(file["path"]).read_text(encoding="utf-8-sig"))
            records = data.get("records") if isinstance(data, dict) else data
            if not isinstance(records, list):
                raise ValueError("Un catálogo histórico no contiene una lista de registros.")
            groups[sha] = {"sha256": sha, "paths": [], "records": records}
        groups[sha]["paths"].append(file["path"])
    return list(groups.values())


def historical_occurrences(files, rows, append_missing=True):
    """Relate hash-only history to captured URLs without assuming station identity."""
    audit = next((f for f in files if Path(f["path"]).name == "iptv-audit.sqlite" and f["role"] == "sqlite"), None)
    staging = next((f for f in files if Path(f["path"]).name == "source-audit-phase5.sqlite" and f["role"] == "sqlite"), None)
    if not audit or not staging:
        return []
    with closing(sqlite3.connect(Path(staging["path"]).as_uri() + "?mode=ro", uri=True)) as db:
        staged = defaultdict(set)
        for source, url_hash, url in db.execute("SELECT source_id,url_hash,original_url FROM entries"):
            staged[(source, url_hash)].add(url)
    traces = defaultdict(list)
    whitespace_traces = defaultdict(list)
    existing_missing = {}
    for row in rows:
        traces[(row["source"], row["url"])].append(row["trace_id"])
        whitespace_traces[(row["source"], row["url"].strip())].append(row["trace_id"])
        if row["source"].startswith("historical:"):
            existing_missing[(row["source"], row["ordinal"])] = row["trace_id"]
    result = []
    path = Path(audit["path"])
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        for source, ordinal, url_hash, identifier, name, country, group, logo_hash in db.execute(
            "SELECT source_id,ordinal,url_hash,tvg_id,name,country,group_name,logo_hash FROM occurrences "
            "ORDER BY source_id,ordinal"
        ):
            urls = staged.get((source, url_hash), set())
            matching = sorted({trace for url in urls for trace in traces.get((source, url), [])})
            match_method = "exact_url" if matching else None
            if not matching:
                matching = sorted({trace for url in urls for trace in whitespace_traces.get((source, url), [])})
                if matching:
                    match_method = "whitespace_comparison_candidate"
            history = {"source": source, "ordinal": ordinal, "url_hash": url_hash, "identifier": identifier,
                       "name": name, "country": country, "group": group, "logo_hash": logo_hash,
                       "origin": f"{path}#occurrences", "matching_trace_ids": matching,
                       "match_method": match_method,
                       "url_recoverable_from_staging": bool(urls)}
            missing_key = (f"historical:{source}", ordinal)
            if not urls and missing_key in existing_missing:
                history["unrecoverable_trace_id"] = existing_missing[missing_key]
            elif not urls and append_missing:
                item = {"name": name or "", "url": "", "identifier": identifier or "", "logo": "",
                        "group": group or "", "country": country or "", "language": "",
                        "attributes": {}, "original": dict(history), "malformed": False}
                source_info = {"source": f"historical:{source}", "origin": history["origin"], "snapshot": None,
                               "sha256": audit["sha256"], "country": country or ""}
                extra = record(source_info, item, ordinal)
                extra["quarantine_reasons"].append("url_historica_solo_hash")
                rows.append(extra)
                history["unrecoverable_trace_id"] = extra["trace_id"]
            result.append(history)
    return result


def consolidate(rows):
    """Collapse only identical original records with compatible classification."""
    groups = {}
    for row in rows:
        key = json.dumps([row["record_sha256"], row["type"], row["country"],
                          row["classification"], row["confidence"], row["verification"]],
                         ensure_ascii=False, separators=(",", ":"))
        identifier = digest(key.encode())
        if identifier not in groups:
            groups[identifier] = {**row, "consolidation_id": identifier, "occurrence_ids": []}
        groups[identifier]["occurrence_ids"].append(row["trace_id"])
    return list(groups.values())


def alternative_addresses(rows, references):
    candidates = defaultdict(lambda: defaultdict(list))
    for row in rows:
        if row["identifier"] and row["url"]:
            candidates[row["identifier"].casefold()][row["url"]].append(row["trace_id"])
    possible = [{"identifier": key, "addresses": [
        {"url": url, "occurrence_ids": ids} for url, ids in sorted(addresses.items())]}
        for key, addresses in sorted(candidates.items()) if len(addresses) > 1]
    historical = []
    for reference in references:
        for ordinal, item in enumerate(reference["records"]):
            if not isinstance(item, dict) or not isinstance(item.get("streamAlternatives"), list):
                continue
            for index, value in enumerate(item["streamAlternatives"]):
                historical.append({"reference_sha256": reference["sha256"], "record_ordinal": ordinal,
                                   "alternative_ordinal": index, "original": value})
    return {"possible_identifier_matches": possible, "historical_reference_alternatives": historical}


def record(source, item, ordinal):
    original = item["original"]
    name = text(item["name"])
    url = item["url"] if isinstance(item["url"], str) else ""
    reasons = []
    if not name:
        reasons.append("nombre_vacio")
    if not valid_url(url):
        reasons.append("url_vacia_o_invalida")
    if item["malformed"]:
        reasons.append("estructura_m3u_incorrecta")
    attrs = item["attributes"]
    kind, classification, confidence, verification, evidence = assessment(
        source["source"], item["group"], attrs, url, name=name)
    key = json.dumps([source["source"], source["sha256"], ordinal], ensure_ascii=False, separators=(",", ":"))
    return {
        "trace_id": digest(key.encode()), "source": source["source"], "origin": source["origin"],
        "snapshot": source["snapshot"], "source_sha256": source["sha256"], "ordinal": ordinal,
        "name": name, "url": url, "identifier": text(item["identifier"]),
        "original_record_id": item.get("record_id"),
        "logo": item["logo"], "group": text(item["group"]), "language": text(item["language"]),
        "country": text(item["country"] or source["country"]), "attributes": attrs,
        "original": original, "type": kind, "classification": classification, "confidence": confidence,
        "verification": verification, "evidence": evidence, "availability": "not_verifiable",
        "technical_result": None, "record_sha256": digest(json.dumps(original, ensure_ascii=False, sort_keys=True).encode()),
        "url_analysis": url_analysis(url),
        "changes": ["nombre_normalizado"] if name != item["name"] else [], "quarantine_reasons": reasons,
        "sensitive_url": sensitive_url(url), "optional_missing": [
            key for key in ("identifier", "logo", "group", "language", "country")
            if not (item[key] or (key == "country" and source["country"]))
        ],
        "normalized": name != item["name"],
    }


def inspect(project, history, probe_checks=None):
    paths = discover(project, history)
    files = []
    by_hash = defaultdict(list)
    for path in paths:
        try:
            if path.suffix.lower() in (".sqlite", ".sqlite3", ".db", ".db3"):
                check_wal(path)
            data = path.read_bytes()
        except (OSError, ValueError) as error:
            files.append({"path": str(path), "format": path.suffix.lower()[1:],
                          "size": None, "sha256": None, "role": "unavailable",
                          "error": f"{type(error).__name__}: {error}"})
            continue
        sha = digest(data)
        role = ("reduced_reference" if path.name in ("live-tv.json", "radio.json", "fase6-live-tv-backup.json",
                                                     "fase6-radio-backup.json") else
                "playlist" if path.suffix.lower() in (".m3u", ".m3u8") or
                path.name.lower().endswith((".m3u.bak", ".m3u8.bak")) else
                "sqlite" if path.suffix.lower() in (".sqlite", ".sqlite3", ".db", ".db3") else "other_json")
        if role == "other_json":
            try:
                if json_records(data) is not None:
                    role = "json_catalog"
            except (UnicodeDecodeError, json.JSONDecodeError):
                role = "invalid_json"
        entry = {"path": str(path), "format": path.suffix.lower()[1:], "size": len(data), "sha256": sha, "role": role}
        files.append(entry)
        by_hash[sha].append(str(path))
    dbs = [Path(f["path"]) for f in files if f["role"] == "sqlite" and
           Path(f["path"]).name == "source-audit-phase5.sqlite"]
    lists, issues, snapshots = [], {}, []
    seen_captures = set()
    ordered_files = sorted(files, key=lambda f: (Path(f["path"]) not in dbs, f["path"]))
    for f in ordered_files:
        path = Path(f["path"])
        if f["role"] != "sqlite":
            continue
        try:
            with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
                tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        except sqlite3.Error as error:
            f["role"], f["error"] = "unavailable", f"{type(error).__name__}: {error}"
            continue
        if not {"snapshots", "snapshot_attempts", "sources"}.issubset(tables):
            continue
        try:
            backup_lists, backup_issues, backup_snapshots = snapshot_lists(path, all_versions=True)
        except (sqlite3.Error, ValueError) as error:
            f["role"], f["error"] = "unavailable", f"{type(error).__name__}: {error}"
            continue
        snapshots.extend({"database": str(path), **item} for item in backup_snapshots)
        for reason, count in backup_issues.items():
            key = reason if path in dbs else f"backup:{reason}"
            issues[key] = issues.get(key, 0) + count
        for item in backup_lists:
            key = (item["source"], item["sha256"])
            if key not in seen_captures:
                lists.append(item)
                seen_captures.add(key)
    hashes = {item["sha256"] for item in lists}
    for f in files:
        if f["role"] not in ("playlist", "json_catalog"):
            continue
        if f["sha256"] in hashes:
            f["role"] = "duplicate_playlist"
            continue
        path = Path(f["path"])
        lists.append({"source": str(path.relative_to(project)) if project in path.parents else str(path),
                      "source_name": path.name, "country": "", "format": f["format"],
                      "snapshot": None, "sha256": f["sha256"], "body": path.read_bytes(), "expected": None,
                      "origin": str(path)})
        hashes.add(f["sha256"])
    rows = []
    counts = []
    for source in lists:
        parsed = json_records(source["body"]) if source.get("format") == "json" else m3u_records(source["body"])
        if parsed is None:
            raise ValueError("El catálogo JSON cambió durante el análisis.")
        rows.extend(record(source, item, i) for i, item in enumerate(parsed))
        counts.append({k: source[k] for k in ("source", "source_name", "origin", "snapshot", "sha256", "expected")})
        counts[-1]["parsed"] = len(parsed)
    historical_records = historical_occurrences(files, rows)
    checks = stored_checks(files)
    evidence_by_identity = defaultdict(set)
    evidence_by_url = defaultdict(set)
    for r in rows:
        historical = checks.get(r["url"])
        live = (probe_checks or {}).get(digest(r["url"].encode()))
        r["technical_result"] = max((x for x in (historical, live) if x),
                                    key=lambda x: x["checked_at"], default=None)
        if r["technical_result"]:
            r["technical_result"] = dict(r["technical_result"])
            for field in ("format", "audio_tracks", "video_tracks"):
                r["technical_result"].setdefault(field, None)
        r["availability"] = availability(r["technical_result"])
        if r["type"] != "unclassified" and r["identifier"] and not r["quarantine_reasons"]:
            evidence_by_identity[(r["url"], r["identifier"].casefold())].add(r["type"])
        if r["type"] != "unclassified" and not r["quarantine_reasons"]:
            evidence_by_url[r["url"]].add(r["type"])
    for r in rows:
        identity = (r["url"], r["identifier"].casefold())
        kinds = evidence_by_identity.get(identity, set()) if r["identifier"] else set()
        url_kinds = evidence_by_url.get(r["url"], set())
        if len(kinds) > 1 or len(url_kinds) > 1:
            r["evidence"].append({"kind": None, "basis": "conflicting_exact_url_or_identity"})
            if r["verification"] != "verified":
                r["type"], r["confidence"] = "unclassified", "low"
        elif r["type"] == "unclassified" and len(url_kinds) == 1:
            candidate = next(iter(url_kinds))
            if not any(e["basis"] == "contradictory_metadata" or
                       (e["kind"] is not None and e["kind"] != candidate) for e in r["evidence"]):
                r["type"] = candidate
                r["confidence"] = "medium"
                r["evidence"].append({"kind": candidate, "basis": "same_exact_url"})
    urls = Counter(r["url"] for r in rows if r["url"])
    url_availability = {r["url"]: r["availability"] for r in rows if r["url"]}
    names = Counter(text(r["name"]).casefold() for r in rows if r["name"])
    names_by_url = defaultdict(set)
    for r in rows:
        if r["url"] and r["name"]:
            names_by_url[r["url"]].add(r["name"].casefold())
    exact = Counter(json.dumps(r["original"], ensure_ascii=False, sort_keys=True) for r in rows)
    for r in rows:
        r["repeated_url"] = urls[r["url"]] > 1 if r["url"] else False
        r["url_with_different_names"] = len(names_by_url[r["url"]]) > 1 if r["url"] else False
        r["possible_name_duplicate"] = names[text(r["name"]).casefold()] > 1 if r["name"] else False
        r["exact_duplicate"] = exact[json.dumps(r["original"], ensure_ascii=False, sort_keys=True)] > 1
    stats = {
        "files_by_format": dict(sorted(Counter(f["format"] for f in files).items())),
        "classification_config_sha256": digest(CONFIG_PATH.read_bytes()),
        "files": len(files), "lists": len(lists), "occurrences": len(rows),
        "distinct_urls": len(urls), "distinct_identifiers": len({r["identifier"] for r in rows if r["identifier"]}),
        "empty_names": sum(not r["name"] for r in rows),
        "invalid_urls": sum(not valid_url(r["url"]) for r in rows),
        "malformed": sum("estructura_m3u_incorrecta" in r["quarantine_reasons"] for r in rows),
        "sensitive_urls": sum(r["sensitive_url"] for r in rows),
        "optional_incomplete": sum(bool(r["optional_missing"]) for r in rows),
        "normalized": sum(r["normalized"] for r in rows),
        "repeated_url_occurrences": sum(r["repeated_url"] for r in rows),
        "exact_duplicate_occurrences": sum(r["exact_duplicate"] for r in rows),
        "possible_name_duplicate_occurrences": sum(r["possible_name_duplicate"] for r in rows),
        "quarantine": sum(bool(r["quarantine_reasons"]) for r in rows),
        "classified_before_quarantine": dict(sorted(Counter(r["type"] for r in rows).items())),
        "kept_by_type": dict(sorted(Counter(r["type"] for r in rows if not r["quarantine_reasons"]).items())),
        "by_type": {
            kind: {"occurrences": len(subset), "distinct_urls": len({r["url"] for r in subset if r["url"]}),
                   "distinct_identifiers": len({r["identifier"] for r in subset if r["identifier"]})}
            for kind in ("tv", "radio", "unclassified")
            for subset in [[r for r in rows if r["type"] == kind]]
        },
        "file_duplicates": [{"sha256": sha, "files": len(paths)}
                            for sha, paths in sorted(by_hash.items()) if len(paths) > 1],
        "snapshot_issues": issues,
        "classification_quarantine": sum(not r["quarantine_reasons"] and r["type"] == "unclassified" for r in rows),
        "structural_quarantine": sum(bool(r["quarantine_reasons"]) for r in rows),
        "classification_results": {
            f"{kind}_{level}": sum(not r["quarantine_reasons"] and r["type"] == kind and
                                   r["classification"] == level for r in rows)
            for kind in ("tv", "radio") for level in ("confirmed", "provisional")
        },
        "availability_by_occurrence": {
            state: sum(r["availability"] == state for r in rows)
            for state in ("available", "no_response", "authorization_required", "not_verifiable")
        },
        "availability_by_url": {
            state: sum(value == state for value in url_availability.values())
            for state in ("available", "no_response", "authorization_required", "not_verifiable")
        },
        "stored_checks_matched": sum(r["technical_result"] is not None for r in rows),
        "different_names_same_url": sum(r["url_with_different_names"] for r in rows),
        "warnings": [] if dbs else ["No se encontró el staging principal; solo se analizaron archivos de listas."],
    }
    stats["consolidated_by_type"] = {
        kind: len(consolidate([r for r in rows if not r["quarantine_reasons"] and r["type"] == kind]))
        for kind in ("tv", "radio")
    }
    references = reduced_references(files)
    stats["historical_reference_files_unique"] = len(references)
    stats["historical_reference_records"] = sum(len(item["records"]) for item in references)
    stats["historical_reference_alternatives"] = sum(
        len(record.get("streamAlternatives", [])) for item in references for record in item["records"]
        if isinstance(record, dict) and isinstance(record.get("streamAlternatives", []), list))
    stats["historical_occurrences"] = len(historical_records)
    stats["historical_hash_only_unrecoverable"] = sum("unrecoverable_trace_id" in item for item in historical_records)
    stats["possible_alternative_identifier_groups"] = len(
        alternative_addresses(rows, references)["possible_identifier_matches"])
    stats["unavailable_files"] = sum(f["role"] == "unavailable" for f in files)
    return files, counts, snapshots, historical_sources(files), rows, stats


def write_json(path, value):
    if path.is_symlink():
        raise ValueError("El archivo de salida es un enlace simbólico.")
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    path.chmod(0o600)


def write_m3u(path, rows):
    if path.is_symlink():
        raise ValueError("El archivo de salida es un enlace simbólico.")
    with path.open("w", encoding="utf-8", newline="\n") as out:
        out.write("#EXTM3U\n")
        for r in rows:
            values = dict(r["attributes"])
            for key, field in (("tvg-id", "identifier"), ("tvg-logo", "logo"), ("group-title", "group"),
                               ("tvg-language", "language"), ("tvg-country", "country")):
                if r[field]:
                    values[key] = r[field]
            attrs = []
            for key, value in values.items():
                if re.fullmatch(r"[\w-]+", key) and value:
                    safe = str(value).replace('"', "'").replace("\r", " ").replace("\n", " ")
                    attrs.append(f'{key}="{safe}"')
            out.write("#EXTINF:-1" + (" " + " ".join(attrs) if attrs else "") + "," +
                      r["name"].replace("\r", " ").replace("\n", " ") + "\n")
            original = r["original"]
            if isinstance(original, dict):
                for directive in original.get("directives", []):
                    if isinstance(directive, str) and directive.lstrip().startswith("#"):
                        out.write(directive.replace("\r", " ").replace("\n", " ") + "\n")
            out.write(r["url"] + "\n" if valid_url(r["url"]) else "# M3UA: URL inválida o ausente; consultar JSON\n")
    path.chmod(0o600)


def apply(output, files, counts, snapshots, sources, rows, stats, used_probes=False):
    directories = ["input", "analysis", "cleaned", "categories", "categories/tv", "categories/radio",
                   "categories/unclassified", "quarantine", "reports"]
    for name in directories:
        directory = output / name
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        if directory.is_symlink() or directory.stat().st_uid != os.getuid() or stat.S_IMODE(directory.stat().st_mode) & 0o077:
            raise ValueError(f"Directorio de salida no privado: {directory}")
    for f in files:
        if f["role"] == "unavailable":
            continue
        path = Path(f["path"])
        target = output / "input" / (f["sha256"] + path.suffix.lower())
        if f["role"] == "sqlite":
            check_wal(path)
        if digest(path.read_bytes()) != f["sha256"]:
            raise ValueError("Una fuente cambió durante el análisis.")
        if target.is_symlink():
            raise ValueError("Una copia de salida es un enlace simbólico.")
        shutil.copyfile(path, target)
        target.chmod(0o600)
        if f["role"] == "sqlite":
            check_wal(path)
        if digest(target.read_bytes()) != f["sha256"]:
            raise ValueError("No se pudo verificar una copia.")
        f["private_copy"] = str(target)
    write_json(output / "analysis/inventory.json", files)
    write_json(output / "analysis/lists.json", counts)
    write_json(output / "analysis/snapshots.json", snapshots)
    write_json(output / "analysis/historical-sources.json", sources)
    historical = historical_occurrences(files, rows, append_missing=False)
    write_json(output / "analysis/historical-occurrences.json", historical)
    references = reduced_references(files)
    write_json(output / "analysis/reduced-references.json", references)
    write_json(output / "reports/alternative-addresses.json", alternative_addresses(rows, references))
    write_json(output / "analysis/before-after.json", stats)
    kept = [r for r in rows if not r["quarantine_reasons"]]
    quarantine = [r for r in rows if r["quarantine_reasons"]]
    classification_quarantine = [r for r in kept if r["type"] == "unclassified"]
    write_json(output / "cleaned/records.json", kept)
    groups = {}
    for category in ("tv", "radio", "unclassified"):
        subset = [r for r in kept if r["type"] == category]
        consolidated = consolidate(subset) if category != "unclassified" else subset
        for entry in consolidated:
            if "consolidation_id" in entry:
                for trace_id in entry["occurrence_ids"]:
                    groups[trace_id] = entry["consolidation_id"]
        name = "records" if category == "unclassified" else category
        write_json(output / f"categories/{category}/{name}.json", consolidated)
        write_m3u(output / f"categories/{category}/{name}.m3u", consolidated)
    write_json(output / "quarantine/records.json", quarantine)
    write_m3u(output / "quarantine/records.m3u", quarantine)
    write_json(output / "quarantine/quarantine_structural.json", quarantine)
    write_json(output / "quarantine/quarantine_classification.json", classification_quarantine)
    write_json(output / "reports/exclusions.json", [
        {"trace_id": r["trace_id"], "source": r["origin"], "reason": r["quarantine_reasons"],
         "original": r["original"], "result": "structural_quarantine", "output": "quarantine/quarantine_structural.json"}
        for r in quarantine] + [
        {"trace_id": r["trace_id"], "source": r["origin"], "reason": ["clasificacion_no_resuelta"],
         "original": r["original"], "result": "classification_quarantine",
         "output": "quarantine/quarantine_classification.json"} for r in classification_quarantine])
    write_json(output / "reports/traceability.json", [
        {"trace_id": r["trace_id"], "source": r["origin"], "ordinal": r["ordinal"],
         "record_sha256": r["record_sha256"], "consolidation_id": groups.get(r["trace_id"]),
         "output": ("quarantine/quarantine_structural.json" if r["quarantine_reasons"] else
                    "quarantine/quarantine_classification.json" if r["type"] == "unclassified" else
                    f'categories/{r["type"]}/{r["type"]}.json')}
        for r in rows])
    write_json(output / "reports/consolidated-duplicates.json", [
        {"consolidation_id": entry["consolidation_id"], "type": category,
         "occurrence_ids": entry["occurrence_ids"]}
        for category in ("tv", "radio")
        for entry in consolidate([r for r in kept if r["type"] == category])
        if len(entry["occurrence_ids"]) > 1])
    write_json(output / "reports/classification_evidence.json", [
        {"trace_id": r["trace_id"], "type": r["type"], "classification": r["classification"],
         "confidence": r["confidence"], "verification": r["verification"], "evidence": r["evidence"],
         "availability": r["availability"], "technical_result": r["technical_result"]} for r in rows])
    write_json(output / "reports/summary.json", stats)
    report = output / "reports/cleaning_report.md"
    if report.is_symlink():
        raise ValueError("El informe es un enlace simbólico.")
    report.write_text(
        "# Limpieza y clasificación\n\n"
        "Los datos son apariciones, no estaciones únicas. Los registros consolidados "
        "agrupan exclusivamente originales idénticos y no confirman estaciones. "
        "Las referencias reducidas y sus alternativas permanecen aisladas y no "
        "establecen coincidencias ni clasificación. Las capturas repetidas en "
        "respaldos no se suman como nuevas listas.\n\n"
        f"De {stats['historical_occurrences']} apariciones históricas, "
        f"{stats['historical_hash_only_unrecoverable']} solo conservan la huella "
        "de URL y figuran en cuarentena estructural. Las demás relaciones "
        "históricas son candidatas, no identidades confirmadas.\n\n"
        "El inventario, las capturas fallidas, las alternativas y las trazas se "
        "detallan en los archivos privados de analysis/ y reports/. "
        "La disponibilidad se basa en "
        + ("evidencia histórica y muestreo técnico local. " if used_probes else
           "evidencia histórica; no se realizaron solicitudes de red nuevas. ") +
        "Una respuesta técnica no confirma reproducción. La mayor parte de las "
        "direcciones carece de evidencia de pistas; las clasificaciones "
        "provisionales no son verificaciones de reproducción.\n\n"
        "```json\n" + json.dumps(stats, ensure_ascii=False, indent=2, sort_keys=True) + "\n```\n",
        encoding="utf-8")
    report.chmod(0o600)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("dry-run", "apply", "import", "classify"))
    parser.add_argument("--project", type=Path, required=True)
    parser.add_argument("--history", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--checks", type=Path, help="Evidencia privada de muestreo técnico anterior")
    parser.add_argument("--sources", type=Path, help="Directorio privado con import-plan.json verificado")
    parser.add_argument("--inventory", type=Path, help="Inventario privado de la etapa de importación")
    parser.add_argument("--previous", type=Path, help="Evidencia privada de recuperaciones anteriores")
    args = parser.parse_args(argv)
    project = args.project.resolve()
    if args.mode == "classify":
        if not args.output or not args.sources or not args.inventory or not args.previous:
            parser.error("classify requiere --output, --sources, --inventory y --previous")
        if args.history or args.checks:
            parser.error("classify no admite --history ni --checks")
        from classify_inventory import build
        os.umask(0o077)
        print(json.dumps(build(args.inventory, args.sources, args.previous, args.output, project),
                         ensure_ascii=False, indent=2, sort_keys=True))
        return
    if args.mode == "import":
        if not args.output or not args.sources:
            parser.error("import requiere --output privado y --sources")
        if args.history or args.checks or args.inventory or args.previous:
            parser.error("import no admite --history, --checks, --inventory ni --previous")
        from import_inventory import build
        os.umask(0o077)
        print(json.dumps(build(args.sources, args.output, project), ensure_ascii=False, indent=2, sort_keys=True))
        return
    if args.sources or args.inventory or args.previous:
        parser.error("--sources, --inventory y --previous requieren import o classify")
    output = private_root(args.output, project) if args.mode == "apply" and args.output else None
    if args.mode == "apply" and output is None:
        parser.error("apply requiere --output privado")
    if output and args.history:
        history = args.history.resolve()
        if output == history or history in output.parents:
            raise ValueError("Las salidas deben estar fuera del directorio histórico.")
    probes = None
    if args.checks:
        path = args.checks.resolve()
        private_root(path.parent, project)
        if not path.is_file() or path.stat().st_uid != os.getuid() or stat.S_IMODE(path.stat().st_mode) & 0o077:
            raise ValueError("El archivo de evidencia debe ser privado y pertenecer al usuario.")
        probes = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(probes, dict) or not all(
            re.fullmatch(r"[a-f0-9]{64}", k) and isinstance(v, dict) and
            all(field in v for field in ("checked_at", "http_status", "accessible", "format_identified", "outcome"))
            for k, v in probes.items()
        ):
            raise ValueError("Archivo de evidencia inválido.")
    files, counts, snapshots, sources, rows, stats = inspect(project, args.history.resolve() if args.history else None, probes)
    if output:
        apply(output, files, counts, snapshots, sources, rows, stats, probes is not None)
    print(json.dumps(stats, ensure_ascii=False, indent=2, sort_keys=True))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, sqlite3.Error) as error:
        print(f"Error: {error}", file=sys.stderr)
        sys.exit(1)
