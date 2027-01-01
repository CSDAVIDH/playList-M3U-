#!/usr/bin/env python3
"""Revisa únicamente la cuarentena clasificatoria y actualiza TV/RADIO."""

import argparse
from collections import Counter, defaultdict
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from contextlib import closing
from datetime import datetime, timezone
import csv
import hashlib
import http.client
import json
import os
from pathlib import Path
import socket
import sqlite3
import ssl
import tempfile
import time

from clean import assessment as assess_appearance
from clean import classification_kinds, digest, m3u_records, valid_url
from classify_inventory import technical_kind, write_array, write_playlist
import deep_recovery
import export_stage4
import recover


TRANSIENT_ERRORS = {
    "ConnectionError", "ConnectionRefusedError", "ConnectionResetError",
    "TimeoutError", "gaierror", "OSError", "RemoteDisconnected",
}
OUTPUTS = {
    "tv": ("TV.json", "TV.m3u", "Otros canales"),
    "radio": ("RADIO.json", "RADIO.m3u", "Otros radios"),
}
UNTOUCHED = ("TV_24_7.json", "TV_24_7.m3u", "VOD.json", "VOD.m3u")


def checked_at():
    return datetime.now(timezone.utc).isoformat()


def observation_status(observation):
    status = observation.get("http_status")
    if status is None and observation.get("redirects"):
        status = observation["redirects"][-1].get("http_status")
    return status


def observations_for(group):
    result = list(group.get("historical_observations") or [])
    if group.get("deep_recovery_observation"):
        result.append(group["deep_recovery_observation"])
    return result


def infer_type(group, rows):
    declared = set()
    technical = set(group.get("technical_types_observed") or [])
    basis = set()
    observations = observations_for(group)

    for row in rows:
        if row["media_type"] in ("tv", "radio"):
            declared.add(row["media_type"])
            basis.add("existing_appearance_classification")
        attributes = json.loads(row["attributes_json"])
        metadata_kinds = classification_kinds(
            row["source_id"], row["group_name"], attributes)
        declared.update(metadata_kinds)
        if metadata_kinds:
            basis.add("playlist_group_or_attributes")
        for item in json.loads(row["evidence_json"]):
            if item.get("kind") in ("tv", "radio"):
                declared.add(item["kind"])
                basis.add(item.get("basis") or "stored_appearance_evidence")
            elif item.get("basis") == "contradictory_metadata":
                declared.update(("tv", "radio"))
                basis.add("contradictory_metadata")
        candidate, classification, _, _, signals = assess_appearance(
            row["source_id"], row["group_name"], attributes, row["url"],
            name=row["name"])
        if candidate in ("tv", "radio"):
            if classification == "confirmed":
                technical.add(candidate)
            else:
                declared.add(candidate)
            basis.update(signal["basis"] for signal in signals
                         if signal.get("kind") == candidate)

    for observation in observations:
        kind = technical_kind(observation)
        redirects = observation.get("redirects") or []
        if (kind and redirects
                and redirects[0].get("url_id") == digest(group["url"].encode())):
            technical.add(kind)
            basis.add("exact_url_technical_observation")

    technical.intersection_update(("tv", "radio"))
    if len(technical) > 1:
        return None, "conflicting_technical_evidence", sorted(basis)
    if technical:
        kind = next(iter(technical))
        return kind, "technical_evidence", sorted(basis)
    if len(declared) > 1:
        return None, "conflicting_playlist_metadata", sorted(basis)
    if declared:
        return next(iter(declared)), "playlist_metadata", sorted(basis)
    return None, "insufficient_type_evidence", sorted(basis)


def http_check(url):
    result = {
        "checked_at": checked_at(),
        "attempted": True,
        "http_status": None,
        "redirects": [],
        "reason": None,
        "retry_count": 0,
    }
    try:
        chain, _, _, error = recover.fetch(url)
        result["redirects"] = chain
        if chain:
            result["http_status"] = chain[-1].get("http_status")
        result["reason"] = error
    except (OSError, ValueError, UnicodeError, http.client.HTTPException, ssl.SSLError) as error:
        result["reason"] = type(error).__name__
    return result


def bounded_http_check(url):
    result = http_check(url)
    if (result["http_status"] is None
            and result["reason"] not in ("DNSDeferred", "HostDeferred")
            and result["reason"] in TRANSIENT_ERRORS):
        time.sleep(0.5)
        retry = http_check(url)
        retry["retry_count"] = 1
        retry["first_attempt"] = result
        result = retry
    return result


def _read_groups(database):
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise ValueError("El inventario no pasó integrity_check")
        members = defaultdict(list)
        groups = {}
        for row in db.execute("""
                SELECT a.*,m.group_id FROM stage3_members m
                JOIN appearances a ON a.id=m.appearance_id
                WHERE m.destination='classification_quarantine'
                ORDER BY m.group_id,a.id
        """):
            members[row["group_id"]].append(dict(row))
        for row in db.execute("""
                SELECT g.id,g.url,g.metadata_json FROM stage3_groups g
                WHERE EXISTS (
                    SELECT 1 FROM stage3_members m
                    WHERE m.group_id=g.id AND m.destination='classification_quarantine')
                ORDER BY g.id
        """):
            group = json.loads(row["metadata_json"])
            group["id"] = row["id"]
            group["url"] = row["url"]
            groups[row["id"]] = group
        if set(members) != set(groups):
            raise ValueError("Los miembros y grupos de cuarentena no concilian")
        return groups, members


def _input_hash(groups, members):
    records = []
    for identifier, group in groups.items():
        records.append({
            "group_id": identifier,
            "group": group,
            "appearances": [
                {key: row[key] for key in (
                    "id", "source_id", "source_sha256", "media_type", "url", "name",
                    "group_name", "attributes_json", "evidence_json")}
                for row in members[identifier]
            ],
        })
    records.sort(key=lambda item: item["group_id"])
    return hashlib.sha256(json.dumps(
        records, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _latest_observation(groups):
    observations = [
        observation
        for group in groups
        for observation in observations_for(group)
    ]
    return max(observations, key=lambda item: item.get("checked_at") or "") if observations else None


def _ensure_checkpoint(path, input_hash):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink():
        raise ValueError("El checkpoint no puede ser un enlace simbólico")
    db = sqlite3.connect(path)
    db.execute("CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY,value TEXT NOT NULL)")
    db.execute("CREATE TABLE IF NOT EXISTS http_checks (url_id TEXT PRIMARY KEY,url TEXT NOT NULL,result TEXT NOT NULL)")
    saved = db.execute("SELECT value FROM metadata WHERE key='input_hash'").fetchone()
    if saved and saved[0] != input_hash:
        db.close()
        raise ValueError("La cuarentena cambió; no se puede reutilizar este checkpoint")
    db.execute("INSERT OR IGNORE INTO metadata VALUES ('input_hash',?)", (input_hash,))
    db.commit()
    path.chmod(0o600)
    return db


def _cached_result(url, groups, checkpoint):
    url_id = digest(url.encode())
    saved = checkpoint.execute(
        "SELECT result FROM http_checks WHERE url_id=? AND url=?", (url_id, url)).fetchone()
    if saved:
        return json.loads(saved[0])

    observation = _latest_observation(groups)
    if observation and observation_status(observation) is not None:
        result = {
            "checked_at": observation.get("checked_at"),
            "attempted": False,
            "reused_existing_observation": True,
            "http_status": observation_status(observation),
            "redirects": observation.get("redirects") or [],
            "reason": observation.get("reason"),
            "retry_count": 0,
        }
        _save_result(checkpoint, url_id, url, result)
        return result
    if not valid_url(url) or not recover.safe_network_url(url):
        reason = ("missing_or_invalid_url" if not valid_url(url)
                  else "sensitive_or_invalid_destination_not_attempted")
        result = {
            "checked_at": checked_at(), "attempted": False,
            "http_status": None, "redirects": [], "reason": reason, "retry_count": 0,
        }
        _save_result(checkpoint, url_id, url, result)
        return result
    return None


def _save_result(checkpoint, url_id, url, result):
    checkpoint.execute(
        "INSERT INTO http_checks VALUES (?,?,?) ON CONFLICT(url_id) DO UPDATE SET "
        "url=excluded.url,result=excluded.result",
        (url_id, url, json.dumps(result, ensure_ascii=False, sort_keys=True)))
    checkpoint.commit()


def check_urls(groups, checkpoint, workers):
    by_url = defaultdict(list)
    for identifier, group in groups.items():
        by_url[group["url"]].append(group)
    results = {}
    pending = []
    for url, url_groups in by_url.items():
        cached = _cached_result(url, url_groups, checkpoint)
        if cached is None:
            pending.append((digest(url.encode()), url))
        else:
            results[url] = cached

    original_resolver = socket.getaddrinfo
    original_wait = recover.wait_for_host
    socket.getaddrinfo = lambda host, port, *args, **kwargs: deep_recovery.bounded_resolver(
        original_resolver, host, port, *args, **kwargs)
    recover.wait_for_host = deep_recovery.wait_for_host_without_long_block
    try:
        with ThreadPoolExecutor(max_workers=workers) as executor:
            active = {
                executor.submit(bounded_http_check, url): (url_id, url)
                for url_id, url in pending
            }
            while active:
                done, _ = wait(active, return_when=FIRST_COMPLETED)
                for future in done:
                    url_id, url = active.pop(future)
                    result = future.result()
                    _save_result(checkpoint, url_id, url, result)
                    results[url] = result
    finally:
        recover.wait_for_host = original_wait
        socket.getaddrinfo = original_resolver
    return results, sum(bool(result.get("attempted")) for result in results.values())


def _mappings(groups, members):
    resolved = {}
    for identifier, group in groups.items():
        resolved[identifier] = infer_type(group, members[identifier])
    by_url = defaultdict(set)
    for identifier, group in groups.items():
        kind, _, _ = resolved[identifier]
        if kind:
            by_url[group["url"]].add(kind)
    conflicts = {url for url, kinds in by_url.items() if len(kinds) > 1}
    for identifier, group in groups.items():
        if group["url"] in conflicts:
            resolved[identifier] = (None, "conflicting_types_for_exact_url",
                                    resolved[identifier][2])
    return resolved


def _recovery_entry(group, rows, kind, evidence, status_result):
    entry = dict(group)
    entry["type"] = kind
    entry["classification"] = "technical_evidence" if evidence[0] == "technical_evidence" else "provisional"
    entry["confidence"] = "high" if evidence[0] == "technical_evidence" else "medium"
    entry["availability"] = "http_200_response"
    entry["playback_verification"] = "not_confirmed"
    entry["display"] = dict(entry.get("display") or {})
    entry["display"]["group"] = OUTPUTS[kind][2]
    attributes = dict(entry.get("presentation_attributes") or {})
    for key in list(attributes):
        if key.lower() == "group-title":
            del attributes[key]
    attributes["group-title"] = OUTPUTS[kind][2]
    entry["presentation_attributes"] = attributes
    entry["quarantine_recovery"] = {
        "http_status": 200,
        "http_checked_at": status_result.get("checked_at"),
        "http_acceptance_criterion": "HTTP 200 only",
        "type_evidence_basis": evidence[1],
        "type_evidence": evidence[2],
        "playback_confirmed": False,
        "source_appearance_ids": sorted(row["id"] for row in rows),
    }
    entry["stage4_assessment"] = export_stage4.assessment(entry)
    return entry


def _atomic_exports(final_dir, entries_by_kind):
    with tempfile.TemporaryDirectory(prefix=".quarantine-export-", dir=final_dir) as temp:
        temp_dir = Path(temp)
        for kind, entries in entries_by_kind.items():
            json_name, playlist_name, _ = OUTPUTS[kind]
            write_array(temp_dir / json_name, entries)
            write_playlist(temp_dir / playlist_name, entries)
        for path in temp_dir.iterdir():
            os.replace(path, final_dir / path.name)


def _write_json(path, value):
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", newline="\n",
                                     dir=path.parent, prefix=".quarantine-", delete=False) as file:
        json.dump(value, file, ensure_ascii=False, sort_keys=True, indent=2)
        file.write("\n")
        temporary = Path(file.name)
    temporary.chmod(0o600)
    os.replace(temporary, path)


def _write_unresolved(path, groups, members, resolved, results, export_state):
    fields = (
        "appearance_id", "group_id", "source_id", "source_sha256", "ordinal", "line_number",
        "name", "url_original", "http_status", "type_candidate", "type_evidence_basis",
        "unresolved_reason",
    )
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", newline="",
                                     dir=path.parent, prefix=".quarantine-", delete=False) as file:
        writer = csv.DictWriter(file, fieldnames=fields, quoting=csv.QUOTE_ALL)
        writer.writeheader()
        for identifier, group in groups.items():
            kind, evidence_basis, _ = resolved[identifier]
            result = results[group["url"]]
            reasons = []
            if not kind:
                reasons.append(evidence_basis)
            elif result.get("http_status") != 200:
                reasons.append("no_http_response" if result.get("http_status") is None
                               else "http_status_not_200")
            elif export_state[identifier] != "added":
                reasons.append(export_state[identifier])
            if not reasons:
                continue
            for row in members[identifier]:
                writer.writerow({
                    "appearance_id": row["id"], "group_id": identifier,
                    "source_id": row["source_id"], "source_sha256": row["source_sha256"],
                    "ordinal": row["ordinal"], "line_number": row["line_number"],
                    "name": export_stage4.csv_safe(row["name"]),
                    "url_original": export_stage4.csv_safe(row["url"]),
                    "http_status": result.get("http_status") or "",
                    "type_candidate": kind or "",
                    "type_evidence_basis": evidence_basis,
                    "unresolved_reason": ";".join(reasons),
                })
        temporary = Path(file.name)
    temporary.chmod(0o600)
    os.replace(temporary, path)


def _validate(final_dir, additions, original_untouched_hashes):
    for kind, (json_name, playlist_name, group_title) in OUTPUTS.items():
        entries = json.loads((final_dir / json_name).read_text(encoding="utf-8"))
        records = m3u_records((final_dir / playlist_name).read_bytes())
        urls = [entry["url"] for entry in entries]
        if (not (final_dir / playlist_name).read_bytes().startswith(b"#EXTM3U\n")
                or any(record["malformed"] for record in records)
                or len(urls) != len(set(urls))
                or urls != [record["url"] for record in records]):
            raise ValueError(f"{playlist_name} no concilia con {json_name}")
        new_urls = {entry["url"] for entry in additions[kind]}
        for record in records:
            if record["url"] in new_urls and record["group"] != group_title:
                raise ValueError(f"{record['url']} no tiene el grupo requerido")
    for name, old_hash in original_untouched_hashes.items():
        if hashlib.sha256((final_dir / name).read_bytes()).hexdigest() != old_hash:
            raise ValueError(f"{name} fue modificado fuera del alcance")
    return {kind: len(json.loads((final_dir / names[0]).read_text(encoding="utf-8")))
            for kind, names in OUTPUTS.items()}


def run(database, final_dir, checkpoint_path, workers=8):
    database = Path(database).resolve(strict=True)
    final_dir = Path(final_dir)
    if final_dir.is_symlink() or not final_dir.is_dir():
        raise ValueError("La carpeta final debe existir y no ser un enlace simbólico")
    final_dir = final_dir.resolve(strict=True)
    required = [name for names in OUTPUTS.values() for name in names[:2]] + list(UNTOUCHED)
    for name in required:
        path = final_dir / name
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"Falta el archivo de entrega esperado: {name}")
    untouched_hashes = {
        name: hashlib.sha256((final_dir / name).read_bytes()).hexdigest()
        for name in UNTOUCHED
    }
    groups, members = _read_groups(database)
    if sum(len(rows) for rows in members.values()) != 22086:
        raise ValueError("El inventario no contiene las 22.086 apariciones esperadas")
    input_hash = _input_hash(groups, members)
    checkpoint_path = Path(checkpoint_path)
    if checkpoint_path.is_symlink():
        raise ValueError("El checkpoint no puede ser un enlace simbólico")
    checkpoint_path = checkpoint_path.resolve()
    if not checkpoint_path.is_relative_to(final_dir):
        raise ValueError("El checkpoint debe permanecer dentro de delivery/final")
    checkpoint = _ensure_checkpoint(checkpoint_path, input_hash)
    try:
        results, new_checks = check_urls(groups, checkpoint, workers)
    finally:
        checkpoint.close()

    resolved = _mappings(groups, members)
    entries = {
        kind: json.loads((final_dir / names[0]).read_text(encoding="utf-8"))
        for kind, names in OUTPUTS.items()
    }
    existing_urls = {
        kind: {entry["url"] for entry in entries[kind]}
        for kind in OUTPUTS
    }
    export_state = {}
    additions = {kind: [] for kind in OUTPUTS}
    for identifier, group in groups.items():
        kind, basis, evidence = resolved[identifier]
        if not kind or results[group["url"]].get("http_status") != 200:
            continue
        if group["url"] in existing_urls[kind]:
            export_state[identifier] = "already_exported_exact_url"
            continue
        other = "radio" if kind == "tv" else "tv"
        if group["url"] in existing_urls[other]:
            export_state[identifier] = "exact_url_type_conflict"
            continue
        additions[kind].append(
            _recovery_entry(group, members[identifier], kind, (basis, basis, evidence), results[group["url"]]))
        existing_urls[kind].add(group["url"])
        export_state[identifier] = "added"

    for kind in OUTPUTS:
        entries[kind].extend(additions[kind])
        entries[kind].sort(key=lambda item: (item["display"]["name"].casefold(), item["id"]))
    if any(additions.values()):
        _atomic_exports(final_dir, entries)

    groups_by_url = defaultdict(list)
    for group in groups.values():
        groups_by_url[group["url"]].append(group)
    appearance_count = sum(len(rows) for rows in members.values())
    status_counts = Counter(
        str(result["http_status"]) if result.get("http_status") is not None else "no_response"
        for result in results.values())
    no_response_reasons = Counter(
        result.get("reason") or "no_reason"
        for result in results.values() if result.get("http_status") is None)
    type_counts = Counter(kind or "unclassified" for kind, _, _ in resolved.values())
    timeout_count = sum(
        result.get("reason") in ("TimeoutError", "DNSDeferred", "gaierror")
        for result in results.values() if result.get("http_status") is None)
    unresolved_path = final_dir / "CUARENTENA_RECUPERACION_NO_RESUELTA.csv"
    _write_unresolved(unresolved_path, groups, members, resolved, results, export_state)
    details = []
    for url, url_groups in sorted(groups_by_url.items()):
        group_data = []
        for group in url_groups:
            kind, basis, evidence = resolved[group["id"]]
            group_data.append({
                "group_id": group["id"], "type_candidate": kind,
                "type_evidence_basis": basis, "type_evidence": evidence,
                "appearance_ids": sorted(row["id"] for row in members[group["id"]]),
            })
        details.append({"url": url, "result": results[url], "groups": group_data})
    summary = {
        "classification_quarantine_appearances_processed": appearance_count,
        "classification_quarantine_groups": len(groups),
        "unique_urls": len(results),
        "urls_with_http_status": sum(result.get("http_status") is not None for result in results.values()),
        "urls_reusing_existing_http_results": sum(
            bool(result.get("reused_existing_observation")) for result in results.values()),
        "new_http_checks": new_checks,
        "new_http_requests": sum(
            1 + result.get("retry_count", 0)
            for result in results.values() if result.get("attempted")),
        "http_200_responses": status_counts.get("200", 0),
        "http_non_200_responses": sum(
            count for code, count in status_counts.items()
            if code.isdecimal() and int(code) != 200),
        "http_status_counts": dict(sorted(status_counts.items())),
        "http_errors": sum(count for code, count in status_counts.items()
                           if code.isdecimal() and int(code) >= 400),
        "timeouts_or_dns_errors_without_response": timeout_count,
        "urls_without_http_response": status_counts.get("no_response", 0),
        "no_response_reason_counts": dict(sorted(no_response_reasons.items())),
        "type_evidence_groups": dict(sorted(type_counts.items())),
        "new_tv_entries": len(additions["tv"]),
        "new_tv_appearances": sum(
            len(members[identifier]) for identifier, state in export_state.items()
            if state == "added" and resolved[identifier][0] == "tv"),
        "new_radio_entries": len(additions["radio"]),
        "new_radio_appearances": sum(
            len(members[identifier]) for identifier, state in export_state.items()
            if state == "added" and resolved[identifier][0] == "radio"),
        "new_export_totals": _validate(final_dir, additions, untouched_hashes),
        "m3u_export_paths": [str(final_dir / OUTPUTS[kind][1]) for kind in OUTPUTS],
        "json_export_paths": [str(final_dir / OUTPUTS[kind][0]) for kind in OUTPUTS],
        "unresolved_csv": str(unresolved_path),
        "http_results_json": str(final_dir / "CUARENTENA_HTTP_RESULTADOS.json"),
        "checkpoint_sqlite": str(checkpoint_path),
        "playback_confirmed": False,
    }
    _write_json(final_dir / "CUARENTENA_HTTP_RESULTADOS.json", details)
    _write_json(final_dir / "CUARENTENA_RECUPERACION_RESUMEN.json", summary)
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", required=True, help="Inventario conciliado SQLite, solo lectura")
    parser.add_argument("--final", required=True, help="Carpeta delivery/final existente")
    parser.add_argument("--checkpoint", required=True, help="Checkpoint local reanudable")
    parser.add_argument("--workers", type=int, default=8)
    args = parser.parse_args()
    if not 1 <= args.workers <= 8:
        parser.error("--workers debe estar entre 1 y 8")
    print(json.dumps(run(args.database, args.final, args.checkpoint, args.workers),
                     ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
