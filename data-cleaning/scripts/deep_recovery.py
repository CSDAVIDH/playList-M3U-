#!/usr/bin/env python3
"""Reanuda la recuperación privada sin repetir comprobaciones históricas."""

import argparse
from collections import Counter, defaultdict, deque
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from contextlib import closing
from datetime import datetime, timezone
import http.client
import json
import os
from pathlib import Path
from queue import Empty, Queue
import re
import shutil
import socket
import sqlite3
import ssl
import tempfile
import threading
import time
from urllib.parse import urljoin, urlsplit

from clean import check_wal, digest, private_root
from classify_inventory import classify_group, prior_evidence, private_file, technical_kind, write_array, write_playlist
from import_inventory import json_text
from prepare_import import digest_file
import recover


class HostDeferred(OSError):
    pass


class DNSDeferred(socket.gaierror):
    pass


DNS_SLOTS = threading.BoundedSemaphore(16)
THREAD_STATE = threading.local()


def bounded_resolver(original, host, port, *args, **kwargs):
    if not DNS_SLOTS.acquire(blocking=False):
        raise DNSDeferred()
    result = Queue(maxsize=1)

    def resolve():
        try:
            result.put((original(host, port, *args, **kwargs), None))
        except OSError as error:
            result.put((None, error))
        finally:
            DNS_SLOTS.release()

    threading.Thread(target=resolve, daemon=True).start()
    try:
        addresses, error = result.get(timeout=10)
    except Empty as error:
        raise DNSDeferred() from error
    if error is not None:
        raise error
    return addresses


def wait_for_host_without_long_block(host):
    host_id = digest(host.encode())
    while True:
        with recover.RATE_LOCK:
            now = time.monotonic()
            remaining = recover.LAST_HOST_REQUEST.get(host_id, 0) + recover.RATE_SECONDS - now
            if remaining <= 0:
                recover.LAST_HOST_REQUEST[host_id] = now
                return
            if remaining > recover.RATE_SECONDS * 2:
                THREAD_STATE.deferred_until = time.time() + remaining
                raise HostDeferred()
        time.sleep(remaining)


def retryable_history(history):
    transient = {"OSError", "TimeoutError", "gaierror", "ConnectionRefusedError",
                 "ConnectionResetError", "RemoteDisconnected"}
    if not history:
        return False
    for observation in history:
        if observation.get("redirects") or observation.get("reason") not in transient:
            return False
        try:
            checked = datetime.fromisoformat(observation["checked_at"])
            if checked.tzinfo is None or (datetime.now(timezone.utc) - checked).total_seconds() < 7200:
                return False
        except (KeyError, TypeError, ValueError):
            return False
    return True


def reviewable_manifest(url, history):
    if not history or not any(
        item.get("source_table") == "manifest_reviews" and
        item.get("reason") == "manifest_type_not_conclusive" for item in history
    ):
        return False
    for item in history:
        if item.get("reason") in ("protected_manifest_not_followed", "sensitive_or_invalid_destination_not_attempted"):
            return False
        redirects = item.get("redirects") or []
        if redirects and redirects[0].get("url_id") != digest(url.encode()):
            return False
        if any(hop.get("http_status") in (401, 403, 429, 503) for hop in redirects):
            return False
        try:
            checked = datetime.fromisoformat(item["checked_at"])
            if checked.tzinfo is None or (datetime.now(timezone.utc) - checked).total_seconds() < 7200:
                return False
        except (KeyError, TypeError, ValueError):
            return False
    return any(item.get("format") == "hls" and item.get("http_status") in (200, 206)
               for item in history)


def probe_manifest_variants(url):
    result = {
        "checked_at": datetime.now(timezone.utc).isoformat(), "method": "bounded_hls_variants",
        "http_status": None, "content_type": None, "redirects": [], "format": None,
        "streams": [], "technical_playback": "not_confirmed", "type": None,
        "availability": "not_verifiable", "reason": None, "analysis_version": 4,
        "variant_requests": 0,
    }
    queue = deque([(url, 0)])
    seen = set()
    started = time.monotonic()
    try:
        while queue and result["variant_requests"] < 6:
            current, depth = queue.popleft()
            if current in seen or not recover.safe_network_url(current):
                continue
            seen.add(current)
            chain, final, body, error = recover.fetch(current)
            result["variant_requests"] += 1
            result["redirects"].extend(chain)
            if result["variant_requests"] == 1 and chain:
                result["http_status"] = chain[-1]["http_status"]
                result["content_type"] = chain[-1]["content_type"]
                if result["http_status"] in (200, 206):
                    result["availability"] = "available"
                elif result["http_status"] in (401, 403):
                    result["availability"] = "authorization_required"
            if any(hop.get("http_status") in (401, 403, 429, 503) for hop in chain):
                result["reason"] = "access_denied_or_server_cooldown"
                break
            if error or not final or not body:
                result["reason"] = error or "response_without_media_sample"
                continue
            kind, _ = recover.manifest_reference(body)
            if kind:
                result["format"] = "hls"
                if kind == "hls_protected":
                    result["reason"] = "protected_manifest_not_followed"
                    break
                recover.register_manifest_evidence(result, body)
                if result["type"]:
                    result["reason"] = result["classification_reason"]
                    break
                if depth < 2:
                    references = []
                    for line in body.decode("utf-8-sig", errors="replace").splitlines():
                        line = line.strip()
                        if line and not line.startswith("#"):
                            references.append(line)
                        elif line.startswith("#EXT-X-MEDIA:"):
                            match = re.search(r'(?:^|[:,])\s*URI="([^"]+)"', line)
                            if match:
                                references.append(match.group(1))
                    queue.extend((urljoin(final, ref), depth + 1) for ref in references[:3])
                result["reason"] = "manifest_without_conclusive_video"
                continue
            streams, media_format, error = recover.identify_tracks(body)
            result["streams"] = streams
            result["sample_format"] = media_format
            if (not (chain[-1].get("content_type") or "").startswith("image/")
                    and not recover.IMAGE_FORMATS.intersection((media_format or "").split(","))
                    and any(item.get("codec_type") == "video" and not item.get("disposition", {}).get("attached_pic")
                            for item in streams)):
                result["type"] = "tv"
                result["reason"] = "video_track_in_bounded_media_sample"
                break
            result["reason"] = error or "media_type_not_conclusive"
    except (OSError, ValueError, UnicodeError, http.client.HTTPException, ssl.SSLError) as error:
        result["reason"] = type(error).__name__
    finally:
        result["duration_ms"] = int((time.monotonic() - started) * 1000)
    return result


def new_candidates(groups, by_url, checks):
    candidates = []
    reasons = Counter()
    for group in groups:
        if group["type"] != "unclassified":
            continue
        url = group["url"]
        history = checks.get(by_url.get(url), [])
        if not recover.safe_network_url(url):
            reasons["sensitive_or_invalid_destination_not_attempted"] += 1
        elif retryable_history(history):
            candidates.append(group)
            reasons["retry_transient_after_two_hours"] += 1
        elif reviewable_manifest(url, history):
            candidates.append({**group, "probe_mode": "manifest_variants"})
            reasons["review_manifest_variants"] += 1
        elif history:
            reasons["historical_check_not_repeated"] += 1
        else:
            candidates.append(group)
            reasons["no_historical_check"] += 1
    return candidates, reasons


def run_probe(probe, url):
    THREAD_STATE.deferred_until = None
    result = probe(url)
    return result, THREAD_STATE.deferred_until


def initialize_state(output, input_hash, previous):
    state = recover.open_state(output, input_hash)
    old = private_file(previous / "checks.sqlite")
    check_wal(old)
    with closing(sqlite3.connect(old.as_uri() + "?mode=ro", uri=True)) as db:
        for host, not_before, strikes in db.execute(
                "SELECT id,not_before,strikes FROM host_cooldowns WHERE not_before > ?", (time.time(),)):
            state.execute(
                "INSERT INTO host_cooldowns VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET "
                "not_before=max(not_before,excluded.not_before),strikes=max(strikes,excluded.strikes)",
                (host, not_before, strikes))
            with recover.RATE_LOCK:
                recover.HOST_STRIKES[host] = max(recover.HOST_STRIKES.get(host, 0), strikes)
                recover.LAST_HOST_REQUEST[host] = max(
                    recover.LAST_HOST_REQUEST.get(host, 0),
                    time.monotonic() + not_before - time.time() - recover.RATE_SECONDS)
    state.commit()
    return state


def run_checks(groups, db, workers):
    db.execute("CREATE TABLE IF NOT EXISTS deferrals(id TEXT PRIMARY KEY, reason TEXT NOT NULL)")
    completed = {row[0] for row in db.execute("SELECT id FROM checks")}
    queues = defaultdict(deque)
    for group in groups:
        if group["id"] not in completed:
            queues[urlsplit(group["url"]).hostname].append(group)
    hosts = deque(sorted(queues))
    active = {}
    deferred = set()
    deferred_checks = 0
    with ThreadPoolExecutor(max_workers=workers) as executor:
        while hosts or active:
            while hosts and len(active) < workers:
                host = hosts.popleft()
                host_id = digest(host.encode())
                cooldown = db.execute(
                    "SELECT not_before FROM host_cooldowns WHERE id=?", (host_id,)).fetchone()
                if cooldown and cooldown[0] > time.time():
                    deferred.add(host)
                    db.executemany("INSERT OR REPLACE INTO deferrals VALUES (?,?)",
                                   ((item["id"], "host_cooldown") for item in queues[host]))
                    db.commit()
                    continue
                group = queues[host].popleft()
                probe = probe_manifest_variants if group.get("probe_mode") == "manifest_variants" else recover.probe
                active[executor.submit(run_probe, probe, group["url"])] = (host, group)
            if not active:
                continue
            done, _ = wait(active, return_when=FIRST_COMPLETED)
            for future in done:
                host, group = active.pop(future)
                result, deferred_until = future.result()
                if result.get("reason") in ("HostDeferred", "DNSDeferred"):
                    db.execute(
                        "INSERT INTO host_cooldowns VALUES (?,?,0) ON CONFLICT(id) DO UPDATE SET "
                        "not_before=max(not_before,excluded.not_before)",
                        (digest(host.encode()), max(time.time() + 60, deferred_until or 0)))
                    db.execute("INSERT OR REPLACE INTO deferrals VALUES (?,?)",
                               (group["id"], result["reason"]))
                    db.executemany("INSERT OR REPLACE INTO deferrals VALUES (?,?)",
                                   ((item["id"], "host_cooldown") for item in queues[host]))
                    db.commit()
                    deferred.add(host)
                    deferred_checks += 1
                    continue
                db.execute("INSERT INTO checks VALUES (?,?)", (group["id"], json_text(result)))
                db.execute("DELETE FROM deferrals WHERE id=?", (group["id"],))
                origin_id = digest(host.encode())
                previous = db.execute("SELECT strikes FROM host_cooldowns WHERE id=?", (origin_id,)).fetchone()
                previous_strikes = previous[0] if previous else 0
                for hop in result.get("redirects", []):
                    if "backoff_strikes" in hop:
                        db.execute(
                            "INSERT INTO host_cooldowns VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET "
                            "not_before=max(not_before,excluded.not_before),strikes=excluded.strikes",
                            (hop["host_id"], hop.get("retry_after_until", 0), hop["backoff_strikes"]))
                    if hop.get("http_status") in (401, 403, 429, 503):
                        not_before = hop.get("retry_after_until", time.time() + 86400)
                        strikes = hop.get("backoff_strikes", 0)
                        if hop["http_status"] in (429, 503):
                            strikes = max(strikes, previous_strikes + 1)
                            not_before = max(not_before, time.time() + min(60 * 2 ** min(strikes - 1, 6), 3600))
                            with recover.RATE_LOCK:
                                recover.HOST_STRIKES[origin_id] = strikes
                                recover.LAST_HOST_REQUEST[origin_id] = max(
                                    recover.LAST_HOST_REQUEST.get(origin_id, 0),
                                    time.monotonic() + not_before - time.time() - recover.RATE_SECONDS)
                        db.execute(
                            "INSERT INTO host_cooldowns VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET "
                            "not_before=max(not_before,excluded.not_before),strikes=max(strikes,excluded.strikes)",
                            (origin_id, not_before, strikes))
                db.commit()
                if queues[host]:
                    hosts.append(host)
    return deferred_checks + sum(len(queues[host]) for host in deferred)


def export(stage3, output, state, candidates, reasons, deferred, input_hashes):
    checks = {identifier: json.loads(result) for identifier, result in state.execute("SELECT id,result FROM checks")}
    deferrals = dict(state.execute("SELECT id,reason FROM deferrals"))
    candidate_ids = {group["id"] for group in candidates}
    counts = Counter()
    destinations = defaultdict(list)
    with tempfile.TemporaryDirectory(prefix=".deep-export-", dir=output) as temp:
        work = Path(temp)
        db_path = work / "classified.sqlite"
        with closing(sqlite3.connect(stage3.as_uri() + "?mode=ro", uri=True)) as original:
            with closing(sqlite3.connect(db_path)) as db:
                original.backup(db)
                db.row_factory = sqlite3.Row
                db.execute("PRAGMA foreign_keys=ON")
                for record in db.execute("SELECT id,metadata_json FROM stage3_groups").fetchall():
                    group = json.loads(record["metadata_json"])
                    identifier = group["id"]
                    if group["type"] == "unclassified":
                        observation = checks.get(identifier)
                        if observation:
                            redirects = observation.get("redirects") or []
                            if redirects and redirects[0].get("url_id") != digest(group["url"].encode()):
                                raise ValueError("La observación no corresponde a la URL exacta del grupo")
                            if not redirects and technical_kind(observation):
                                raise ValueError("La evidencia técnica no acredita la URL solicitada")
                            group["deep_recovery_observation"] = observation
                            group["deep_recovery_availability"] = observation.get("availability", "not_verifiable")
                            rows = [dict(row) for row in db.execute(
                                "SELECT a.media_type,a.evidence_json FROM appearances a "
                                "JOIN stage3_members m ON a.id=m.appearance_id WHERE m.group_id=?", (identifier,))]
                            old = group["historical_observations"]
                            kind, classification, confidence, conflicts, technical = classify_group(
                                group["scope"], rows, old + [observation])
                            group.update(type=kind, classification=classification, confidence=confidence,
                                         classification_conflicts=conflicts, technical_types_observed=technical)
                            if kind != "unclassified":
                                counts["recovered_" + kind + "_groups"] += 1
                                counts["recovered_" + kind + "_appearances"] += len(group["occurrence_ids"])
                                db.execute("UPDATE stage3_members SET destination=?,reason=NULL WHERE group_id=?",
                                           (kind, identifier))
                        group["deep_recovery_status"] = (
                            "checked" if observation else
                            deferrals.get(identifier, "interrupted_before_check") if identifier in candidate_ids else
                            "sensitive_or_invalid_destination_not_attempted" if not recover.safe_network_url(group["url"])
                            else "historical_check_not_repeated")
                        db.execute("UPDATE stage3_groups SET media_type=?,classification=?,confidence=?,"
                                   "evidence_json=?,metadata_json=? WHERE id=?", (
                                       group["type"], group["classification"], group["confidence"],
                                       json_text(group["historical_observations"] + ([observation] if observation else [])),
                                       json_text(group), identifier))
                    destination = "classification_quarantine" if group["type"] == "unclassified" else group["type"]
                    destinations[destination].append(group)
                    counts[destination + "_groups"] += 1
                    counts[destination + "_appearances"] += len(group["occurrence_ids"])
                total = db.execute("SELECT COUNT(*) FROM appearances").fetchone()[0]
                members = db.execute("SELECT COUNT(*) FROM stage3_members").fetchone()[0]
                structural = db.execute("SELECT COUNT(*) FROM stage3_members WHERE destination='structural_quarantine'").fetchone()[0]
                if total != members or total != structural + sum(
                        counts[key + "_appearances"] for key in ("tv", "radio", "vod", "classification_quarantine")):
                    raise ValueError("Las apariciones no concilian")
                summary = {
                    **dict(sorted(counts.items())), "appearances": total, "structural_appearances": structural,
                    "initial_quarantine_reasons": dict(reasons), "eligible_checks": len(candidates),
                    "completed_checks": len(checks), "deferred_checks": deferred,
                    "pending_checks": len(candidate_ids - checks.keys()),
                    "observation_reasons": dict(sorted(Counter(
                        result.get("reason") or "unspecified" for result in checks.values()).items())),
                    "playback_tests_executed": 0, "activation_performed": False,
                    "exact_url_identity": True, "input_sha256": input_hashes,
                }
                db.execute("INSERT OR REPLACE INTO metadata VALUES ('deep_recovery_summary',?)", (json_text(summary),))
                db.commit()
                if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok" or db.execute("PRAGMA foreign_key_check").fetchone():
                    raise ValueError("La base de salida no pasó las verificaciones de integridad")
        for destination in ("tv", "radio", "vod", "classification_quarantine"):
            destinations[destination].sort(key=lambda group: (group["display"]["name"].casefold(), group["id"]))
            write_array(work / (destination + ".json"), destinations[destination])
            if destination in ("tv", "radio"):
                write_playlist(work / (destination + ".m3u"), destinations[destination])
        for name in ("structural_quarantine.json", "normalized_url_matches.json",
                     "alternative_url_candidates.json", "unresolved_historical_hashes.json",
                     "historical_hash_candidates.json"):
            source = private_file(stage3.parent / name)
            shutil.copyfile(source, work / name)
        (work / "summary.json").write_text(json.dumps(summary, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        for file in work.iterdir():
            file.chmod(0o600)
            os.replace(file, output / file.name)
    return summary


def run(stage3, previous, output, project, workers):
    stage3 = private_file(Path(stage3).resolve())
    check_wal(stage3)
    previous = private_root(Path(previous), Path(project).resolve())
    output = private_root(Path(output), Path(project).resolve())
    if any(output == path or output in path.parents or path in output.parents
           for path in (stage3.parent, previous)):
        raise ValueError("La salida debe estar separada de las entradas")
    if not (output / "checks.sqlite").exists() and any(output.iterdir()):
        raise ValueError("La salida nueva debe estar vacía")
    if not 1 <= workers <= 16:
        raise ValueError("El número de trabajadores debe estar entre 1 y 16")
    by_url, checks, hashes = prior_evidence(previous)
    hashes["stage3_sha256"] = digest_file(stage3)
    input_hash = digest(json_text(hashes).encode())
    with closing(sqlite3.connect(stage3.as_uri() + "?mode=ro", uri=True)) as db:
        if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise ValueError("La base de entrada no pasó integrity_check")
        groups = [json.loads(row[0]) for row in db.execute(
            "SELECT metadata_json FROM stage3_groups WHERE media_type='unclassified'")]
    candidates, reasons = new_candidates(groups, by_url, checks)
    with closing(initialize_state(output, input_hash, previous)) as state:
        original_wait = recover.wait_for_host
        original_resolver = socket.getaddrinfo
        try:
            recover.wait_for_host = wait_for_host_without_long_block
            socket.getaddrinfo = lambda host, port, *args, **kwargs: bounded_resolver(
                original_resolver, host, port, *args, **kwargs)
            deferred = run_checks(candidates, state, workers)
        finally:
            recover.wait_for_host = original_wait
            socket.getaddrinfo = original_resolver
        check_wal(stage3)
        check_wal(previous / "checks.sqlite")
        if (digest_file(stage3) != hashes["stage3_sha256"] or
                digest_file(previous / "checks.sqlite") != hashes["checks_sha256"] or
                digest_file(previous / "analysis/distinct_stream_urls.json") != hashes["groups_sha256"]):
            raise ValueError("Las entradas cambiaron durante la recuperación")
        return export(stage3, output, state, candidates, reasons, deferred, hashes)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stage3", required=True)
    parser.add_argument("--previous", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--project", required=True)
    parser.add_argument("--workers", type=int, default=8)
    args = parser.parse_args()
    summary = run(args.stage3, args.previous, args.output, args.project, args.workers)
    print(json.dumps(summary, sort_keys=True))


if __name__ == "__main__":
    main()
