#!/usr/bin/env python3
"""Recuperación privada y reanudable de transmisiones a partir de resultados existentes."""

import argparse
from collections import Counter, defaultdict, deque
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from contextlib import closing
import copy
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import http.client
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import socket
import sqlite3
import ssl
import subprocess
import sys
import threading
import time
from urllib.parse import unquote, urljoin, urlsplit
import xml.etree.ElementTree as ET

from clean import SENSITIVE, digest, m3u_records, private_root, sensitive_url, valid_url, write_json, write_m3u
from consolidate_urls import comparison_url, consolidate, load_private, prepare_directory
from inventory_outputs import write_inventory_outputs


MAX_BYTES = 131072
RATE_SECONDS = 1.0
TOKEN_PATH = re.compile(r"(?:^|/)[A-Za-z0-9_-]{32,}(?:/|$)")
URL_BYTES = re.compile(rb"https?://[^\s\x00\"'<>\\]+", re.I)
IMAGE_FORMATS = {"image2", "image2pipe", "jpeg_pipe", "png_pipe", "gif", "webp_pipe", "bmp_pipe"}
RATE_LOCK = threading.Lock()
LAST_HOST_REQUEST = {}
HOST_STRIKES = {}
VIDEO_CODEC = re.compile(r"^(?:avc1|avc3|hvc1|hev1|dvh1|dvhe|dvav|dva1|vp09|vp9|vp08|vp8|av01|mp4v|theora)(?:\.|$)", re.I)


def safe_network_url(url):
    if not valid_url(url) or sensitive_url(url):
        return False
    parsed = urlsplit(url)
    path = unquote(parsed.path)
    return (not SENSITIVE.search(unquote(parsed.hostname or ""))
            and not sensitive_url("https://example.invalid" + path) and not TOKEN_PATH.search(path))


def retain_nameless_sources(rows):
    for row in rows:
        if row["quarantine_reasons"] == ["nombre_vacio"] and valid_url(row["url"]):
            row["quarantine_reasons"] = []
            row["changes"].append("nombre_ausente_no_invalida_fuente")
            row["evidence"].append({"basis": "valid_url_without_optional_name"})


def collect_candidates(value, path, candidates):
    pending = [value]
    while pending:
        item = pending.pop()
        if isinstance(item, dict):
            pending.extend(item.values())
        elif isinstance(item, list):
            pending.extend(item)
        elif isinstance(item, bytes):
            for match in URL_BYTES.finditer(item):
                try:
                    candidate = match.group().decode("utf-8")
                except UnicodeDecodeError:
                    continue
                if valid_url(candidate):
                    candidates[candidate].add(str(path))
            try:
                pending.append(item.decode("utf-8"))
            except UnicodeDecodeError:
                continue
        elif isinstance(item, str) and "http" in item.lower():
            if valid_url(item):
                candidates[item].add(str(path))
            raw = item.encode("utf-8")
            for match in URL_BYTES.finditer(raw):
                candidate = match.group().decode("utf-8", errors="ignore")
                if valid_url(candidate):
                    candidates[candidate].add(str(path))
            if item.lstrip().startswith(("{", "[")):
                try:
                    pending.append(json.loads(item))
                except json.JSONDecodeError:
                    pass


def collect_sqlite_candidates(path, candidates):
    tables = 0
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
        names = [row[0] for row in db.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
        for name in names:
            quoted = '"' + name.replace('"', '""') + '"'
            for row in db.execute(f"SELECT * FROM {quoted}"):
                for value in row:
                    if isinstance(value, (str, bytes)):
                        collect_candidates(value, path, candidates)
            tables += 1
    return tables


def search_hashes(rows, history, inventory):
    wanted = defaultdict(list)
    for item in history:
        if "unrecoverable_trace_id" in item:
            wanted[item["url_hash"]].append(item["unrecoverable_trace_id"])
    candidates = defaultdict(set)
    copies = 0
    json_files = 0
    sqlite_files = 0
    sqlite_tables = 0
    unreadable = []
    for item in inventory:
        if item["role"] == "unavailable":
            continue
        path = Path(item["private_copy"])
        data, _ = load_copy(path, item["sha256"])
        copies += 1
        collect_candidates(data, path, candidates)
        if path.suffix.lower() == ".json":
            try:
                collect_candidates(json.loads(data), path, candidates)
                json_files += 1
            except (UnicodeDecodeError, json.JSONDecodeError):
                unreadable.append({"copy_id": item["sha256"], "format": "json"})
        elif item["role"] == "sqlite":
            try:
                sqlite_tables += collect_sqlite_candidates(path, candidates)
                sqlite_files += 1
            except sqlite3.DatabaseError:
                unreadable.append({"copy_id": item["sha256"], "format": "sqlite"})
    # La auditoría histórica aplicaba exactamente new URL(...), sin fragmento,
    # antes de calcular SHA-256. El proceso hijo solo recibe datos por stdin.
    program = """
const crypto = require('crypto');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  const {urls, hashes} = JSON.parse(input);
  const wanted = new Set(hashes);
  const matches = [];
  for (const original of urls) {
    try {
      const url = new URL(original);
      url.hash = '';
      const normalized = url.href;
      const hash = crypto.createHash('sha256').update(normalized).digest('hex');
      if (wanted.has(hash)) matches.push({hash, original, normalized});
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
  }
  process.stdout.write(JSON.stringify(matches));
});
"""
    try:
        completed = subprocess.run(
            ["node", "-e", program], input=json.dumps({"urls": sorted(candidates), "hashes": sorted(wanted)}).encode(),
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=120)
        matches = json.loads(completed.stdout)
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError) as error:
        raise ValueError("No se pudo ejecutar el normalizador histórico") from error
    found = defaultdict(list)
    for match in matches:
        found[match["hash"]].append({"url": match["original"], "normalized_url": match["normalized"],
                                      "verified_copies": sorted(candidates[match["original"]])})
    by_id = {row["trace_id"]: row for row in rows}
    for key, variants in found.items():
        for trace_id in wanted[key]:
            row = by_id[trace_id]
            row["evidence"].append({"basis": "historical_normalized_url_hash_candidate", "url_hash": key,
                                    "candidates": variants, "original_url_proven": False})
    return {"hash_only_records": sum(map(len, wanted.values())),
            "candidate_hash_matches": sum(len(wanted[key]) for key in found),
            "original_urls_proven": 0,
            "verified_copies_searched": copies, "structured_json_files_searched": json_files,
            "structured_sqlite_files_searched": sqlite_files, "sqlite_tables_searched": sqlite_tables,
            "unreadable_structured_copies": unreadable,
            "unmatched_hashes": sorted(set(wanted) - set(found))}


def load_copy(path, expected):
    if path.is_symlink() or not path.is_file() or path.stat().st_uid != os.getuid() or path.stat().st_mode & 0o077:
        raise ValueError("Una copia de entrada no es privada o no existe")
    data = path.read_bytes()
    actual = digest(data)
    if actual != expected:
        raise ValueError("La huella de una copia de entrada no coincide")
    return data, actual


def wait_for_host(host):
    host_id = digest(host.encode())
    while True:
        with RATE_LOCK:
            now = time.monotonic()
            remaining = LAST_HOST_REQUEST.get(host_id, 0) + RATE_SECONDS - now
            if remaining <= 0:
                LAST_HOST_REQUEST[host_id] = now
                return
        time.sleep(min(remaining, 60))


def retry_after_seconds(header):
    header = header.strip()
    if header.isdecimal() and len(header) <= 10:
        return max(1, int(header))
    try:
        when = parsedate_to_datetime(header)
        if when.tzinfo is None:
            when = when.replace(tzinfo=timezone.utc)
        return max(1, math.ceil((when - datetime.now(timezone.utc)).total_seconds()))
    except (ValueError, TypeError, OverflowError):
        return 60


def update_host_backoff(host_id, status, header):
    with RATE_LOCK:
        strikes = HOST_STRIKES.get(host_id, 0)
        if status in (429, 503):
            strikes += 1
            HOST_STRIKES[host_id] = strikes
            delay = max(retry_after_seconds(header), min(60 * 2 ** min(strikes - 1, 6), 3600))
            until = time.time() + delay
            LAST_HOST_REQUEST[host_id] = max(LAST_HOST_REQUEST.get(host_id, 0),
                                             time.monotonic() + delay - RATE_SECONDS)
            return {"backoff_strikes": strikes, "retry_after_until": until}
        if strikes:
            HOST_STRIKES[host_id] = 0
            return {"backoff_strikes": 0}
    return {}


def fetch(url):
    """Petición directa limitada, resolviendo y fijando una IP pública en cada salto."""
    chain = []
    current = url
    for _ in range(4):
        if not safe_network_url(current):
            return chain, None, b"", "sensitive_or_invalid_destination_not_attempted"
        parsed = urlsplit(current)
        host = parsed.hostname
        port = parsed.port or (443 if parsed.scheme.lower() == "https" else 80)
        wait_for_host(host)
        started = time.monotonic()
        addresses = sorted({item[4][0] for item in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)})
        if not addresses or any(not ipaddress.ip_address(addr).is_global for addr in addresses):
            return chain, None, b"", "non_public_destination"
        sock = socket.create_connection((addresses[0], port), timeout=5)
        try:
            if parsed.scheme.lower() == "https":
                sock = ssl.create_default_context().wrap_socket(sock, server_hostname=host)
            conn = http.client.HTTPConnection(host, port, timeout=5)
            conn.sock = sock
            conn.request("GET", parsed.path or "/", headers={
                "Range": f"bytes=0-{MAX_BYTES - 1}", "Accept-Encoding": "identity",
                "User-Agent": "M3UA-local-audit/1.0", "Connection": "close"})
            response = conn.getresponse()
            mime = response.getheader("Content-Type", "").split(";", 1)[0].strip().lower()
            mime = mime if re.fullmatch(r"[a-z0-9.+-]+/[a-z0-9.+-]+", mime) else None
            length = response.getheader("Content-Length", "")
            content_range = response.getheader("Content-Range", "")
            hop = {"url_id": digest(current.encode()), "host_id": digest(host.encode()),
                   "http_status": response.status, "content_type": mime,
                   "content_length": int(length) if length.isdecimal() and len(length) <= 16 else None,
                   "content_range": content_range if re.fullmatch(r"bytes \d+-\d+/(?:\d+|\*)", content_range) else None,
                   "duration_ms": int((time.monotonic() - started) * 1000), "sample_bytes": None}
            chain.append(hop)
            hop.update(update_host_backoff(hop["host_id"], response.status, response.getheader("Retry-After", "")))
            if response.status in (301, 302, 303, 307, 308):
                location = response.getheader("Location")
                if not location:
                    return chain, None, b"", "redirect_without_location"
                current = urljoin(current, location)
                hop["redirect_target_id"] = digest(current.encode())
                if safe_network_url(current):
                    hop["redirect_target_url"] = current
                continue
            body = response.read1(MAX_BYTES) if response.status in (200, 206) else b""
            if response.status in (200, 206):
                hop["sample_bytes"] = len(body)
            hop["duration_ms"] = int((time.monotonic() - started) * 1000)
            return chain, current, body, None
        finally:
            sock.close()
    return chain, None, b"", "redirect_limit"


def identify_tracks(body):
    if not body:
        return [], None, "empty_sample"
    try:
        completed = subprocess.run(
            ["ffprobe", "-v", "error", "-protocol_whitelist", "pipe", "-show_entries",
             "stream=codec_type,codec_name,width,height:stream_disposition=attached_pic:format=format_name",
             "-of", "json", "-i", "pipe:0"],
            input=body, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8, check=False)
        parsed = json.loads(completed.stdout or b"{}")
        streams = [{key: value for key, value in stream.items()
                    if key in ("codec_type", "codec_name", "width", "height", "disposition")}
                   for stream in parsed.get("streams", [])]
        return streams, parsed.get("format", {}).get("format_name"), (
            None if streams else "no_tracks_identified")
    except (OSError, subprocess.TimeoutExpired, json.JSONDecodeError):
        return [], None, "sample_analysis_failed"


def manifest_reference(body):
    text = body.decode("utf-8-sig", errors="replace")
    if not text.lstrip().startswith("#EXTM3U"):
        return None, None
    lines = [line.strip() for line in text.splitlines()]
    encrypted = any(line.startswith(("#EXT-X-KEY:", "#EXT-X-SESSION-KEY:"))
                    and not re.search(r"METHOD\s*=\s*NONE(?:,|$)", line, re.I) for line in lines)
    if encrypted:
        return "hls_protected", None
    for line in lines:
        if line and not line.startswith("#"):
            return "hls", line
    return "hls", None


def manifest_video_evidence(body):
    text = body.decode("utf-8-sig", errors="replace")
    if text.lstrip().startswith("#EXTM3U"):
        for line in text.splitlines():
            line = line.strip()
            if line.startswith(("#EXT-X-STREAM-INF:", "#EXT-X-I-FRAME-STREAM-INF:")):
                codecs = re.search(r'(?:^|[:,])\s*CODECS="([^"]*)"', line, re.I)
                if codecs and any(VIDEO_CODEC.match(item.strip()) for item in codecs.group(1).split(",")):
                    return "hls_master_declares_video_codec"
                if re.search(r"(?:^|[:,])\s*RESOLUTION=\d+x\d+(?:,|$)", line, re.I):
                    return "hls_master_declares_video_resolution"
            if line.startswith("#EXT-X-MEDIA:") and re.search(r"(?:^|[:,])\s*TYPE=VIDEO(?:,|$)", line, re.I):
                return "hls_declares_video_rendition"
        return None
    try:
        root = ET.fromstring(body)
    except ET.ParseError:
        return None
    if root.tag.rsplit("}", 1)[-1] != "MPD":
        return None
    for element in root.iter():
        if element.tag.rsplit("}", 1)[-1] not in ("AdaptationSet", "Representation"):
            continue
        if element.get("contentType", "").lower() == "video" or element.get("mimeType", "").lower().startswith("video/"):
            return "dash_manifest_declares_video_representation"
    return None


def register_manifest_evidence(result, body):
    evidence = manifest_video_evidence(body)
    if evidence and not result["type"]:
        result["type"] = "tv"
        result["evidence_basis"] = "manifest_declared_video_track"
        result["classification_reason"] = evidence


def probe(url):
    result = {"checked_at": datetime.now(timezone.utc).isoformat(), "method": "bounded_http_get",
              "http_status": None, "content_type": None, "redirects": [], "format": None,
              "streams": [], "technical_playback": "not_confirmed", "type": None,
              "availability": "not_verifiable", "reason": None, "analysis_version": 4}
    if not safe_network_url(url):
        result["method"] = "local_only"
        result["reason"] = "sensitive_or_invalid_destination_not_attempted"
        return result
    started = time.monotonic()
    try:
        chain, final, body, error = fetch(url)
        result["redirects"] = chain
        if chain:
            result["http_status"] = chain[-1]["http_status"]
            result["content_type"] = chain[-1]["content_type"]
            if result["http_status"] in (401, 403):
                result["availability"] = "authorization_required"
            elif result["http_status"] in (200, 206):
                result["availability"] = "available"
        if error or not final or not body:
            result["reason"] = error or "response_without_media_sample"
            return result
        kind, reference = manifest_reference(body)
        if kind:
            result["format"] = kind
            register_manifest_evidence(result, body)
            if kind == "hls_protected":
                result["reason"] = "protected_manifest_not_followed"
                return result
            for _ in range(2):
                if not reference:
                    result["reason"] = "manifest_without_usable_media_reference"
                    return result
                child = urljoin(final, reference)
                child_chain, child_final, child_body, error = fetch(child)
                result["redirects"].extend(child_chain)
                if error or not child_final or not child_body:
                    result["reason"] = error or "manifest_reference_not_available"
                    return result
                child_kind, reference = manifest_reference(child_body)
                if child_kind:
                    register_manifest_evidence(result, child_body)
                if child_kind == "hls_protected":
                    result["reason"] = "protected_manifest_not_followed"
                    return result
                if not child_kind:
                    body = child_body
                    break
                final = child_final
            else:
                result["reason"] = "manifest_nesting_limit"
                return result
        elif body.lstrip().startswith(b"<") and re.search(rb"<(?:[\w.-]+:)?MPD(?:\s|>)", body[:4096]):
            result["format"] = "dash"
            register_manifest_evidence(result, body)
            try:
                root = ET.fromstring(body)
                protected = any(element.tag.rsplit("}", 1)[-1] == "ContentProtection" for element in root.iter())
                result["reason"] = "protected_manifest_not_followed" if protected else "dash_segments_not_examined"
            except ET.ParseError:
                result["reason"] = "incomplete_or_invalid_dash_manifest"
            return result
        streams, media_format, error = identify_tracks(body)
        result["streams"] = streams
        result["sample_format"] = media_format
        result["format"] = result["format"] or media_format
        has_video = any(item.get("codec_type") == "video" and not item.get("disposition", {}).get("attached_pic")
                        for item in streams) and not (result["content_type"] or "").startswith("image/") \
            and not IMAGE_FORMATS.intersection((media_format or "").split(","))
        has_audio = any(item.get("codec_type") == "audio" for item in streams)
        if has_video:
            result["type"] = "tv"
            result["evidence_basis"] = "verified_video_track"
            result["classification_reason"] = "video_track_in_bounded_media_sample"
            result["reason"] = "video_track_in_bounded_media_sample"
        elif has_audio and not kind and media_format in ("mp3", "aac"):
            result["type"] = "radio"
            result["reason"] = "audio_track_in_elementary_audio_stream"
        else:
            result["reason"] = error or "media_type_not_conclusive"
    except (OSError, ValueError, UnicodeError, http.client.HTTPException, ssl.SSLError) as error:
        result["reason"] = type(error).__name__
        if result["http_status"] is None and isinstance(error, (TimeoutError, socket.gaierror, ConnectionError)):
            result["availability"] = "no_response"
    finally:
        result["duration_ms"] = int((time.monotonic() - started) * 1000)
    return result


def probe_manifest(url):
    result = {"checked_at": datetime.now(timezone.utc).isoformat(), "method": "manifest_metadata_review",
              "http_status": None, "content_type": None, "redirects": [], "type": None,
              "technical_playback": "not_confirmed", "reason": None, "analysis_version": 4}
    started = time.monotonic()
    try:
        chain, final, body, error = fetch(url)
        result["redirects"] = chain
        if chain:
            result["http_status"] = chain[-1]["http_status"]
            result["content_type"] = chain[-1]["content_type"]
        if error or not final or not body:
            result["reason"] = error or "response_without_manifest"
        else:
            register_manifest_evidence(result, body)
            result["reason"] = result.get("classification_reason", "manifest_type_not_conclusive")
    except (OSError, ValueError, UnicodeError, http.client.HTTPException, ssl.SSLError) as error:
        result["reason"] = type(error).__name__
    finally:
        result["duration_ms"] = int((time.monotonic() - started) * 1000)
    return result


def open_state(output, input_hash):
    path = output / "checks.sqlite"
    if path.is_symlink():
        raise ValueError("El archivo de progreso es un enlace simbólico")
    db = sqlite3.connect(path)
    path.chmod(0o600)
    db.execute("CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    db.execute("CREATE TABLE IF NOT EXISTS checks (id TEXT PRIMARY KEY, result TEXT NOT NULL)")
    db.execute("CREATE TABLE IF NOT EXISTS superseded_checks "
               "(id TEXT NOT NULL, result TEXT NOT NULL, reason TEXT NOT NULL)")
    db.execute("CREATE TABLE IF NOT EXISTS manifest_reviews (id TEXT PRIMARY KEY, result TEXT NOT NULL)")
    db.execute("CREATE TABLE IF NOT EXISTS rate_limit_retries "
               "(id TEXT NOT NULL, mode TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(id, mode))")
    db.execute("CREATE TABLE IF NOT EXISTS host_cooldowns "
               "(id TEXT PRIMARY KEY, not_before REAL NOT NULL, strikes INTEGER NOT NULL DEFAULT 0)")
    if "strikes" not in {row[1] for row in db.execute("PRAGMA table_info(host_cooldowns)")}:
        db.execute("ALTER TABLE host_cooldowns ADD COLUMN strikes INTEGER NOT NULL DEFAULT 0")
    saved = db.execute("SELECT value FROM metadata WHERE key='input_hash'").fetchone()
    if saved and saved[0] != input_hash:
        db.close()
        raise ValueError("Las entradas cambiaron; utiliza un directorio de salida nuevo")
    db.execute("INSERT OR IGNORE INTO metadata VALUES ('input_hash', ?)", (input_hash,))
    for identifier, serialized in db.execute("SELECT id, result FROM checks").fetchall():
        result = json.loads(serialized)
        if result.get("type") == "tv" and result.get("analysis_version", 1) < 3:
            db.execute("INSERT INTO superseded_checks VALUES (?, ?, ?)",
                       (identifier, serialized, "still_image_or_album_art_requires_track_reanalysis"))
            db.execute("DELETE FROM checks WHERE id = ?", (identifier,))
    db.commit()
    now = time.time()
    with RATE_LOCK:
        for identifier, not_before, strikes in db.execute("SELECT id, not_before, strikes FROM host_cooldowns"):
            HOST_STRIKES[identifier] = strikes
            if not_before > now:
                LAST_HOST_REQUEST[identifier] = max(LAST_HOST_REQUEST.get(identifier, 0),
                    time.monotonic() + not_before - now - RATE_SECONDS)
    return db


def preserve_legacy_cooldowns(groups, db):
    urls = {group["id"]: group["url"] for group in groups}
    now = time.time()
    for identifier, serialized in db.execute("SELECT id, result FROM checks"):
        result = json.loads(serialized)
        if any(hop.get("http_status") in (429, 503) and "host_id" not in hop
               for hop in result.get("redirects", [])):
            not_before = datetime.fromisoformat(result["checked_at"]).timestamp() + 300
            host = urlsplit(urls[identifier]).hostname
            if host and not_before > now:
                host_id = digest(host.encode())
                db.execute("INSERT INTO host_cooldowns(id, not_before) VALUES (?, ?) ON CONFLICT(id) DO UPDATE "
                           "SET not_before = max(not_before, excluded.not_before)", (host_id, not_before))
                with RATE_LOCK:
                    LAST_HOST_REQUEST[host_id] = max(LAST_HOST_REQUEST.get(host_id, 0),
                        time.monotonic() + not_before - now - RATE_SECONDS)
    db.commit()


def needs_manifest_review(group, result):
    return (result.get("analysis_version", 1) < 4 and result.get("type") is None
            and result.get("format") in ("hls", "hls_protected", "dash")
            and result.get("availability") == "available" and safe_network_url(group["url"]))


def needs_rate_limit_retry(group, result):
    return (not result.get("type") and safe_network_url(group["url"])
            and any(hop.get("http_status") == 429 for hop in result.get("redirects", [])))


def process(groups, db, workers, checkpoint=None):
    completed = {identifier: json.loads(result) for identifier, result in db.execute("SELECT id, result FROM checks")}
    reviewed = {identifier: json.loads(result) for identifier, result in db.execute("SELECT id, result FROM manifest_reviews")}
    retried = {(identifier, mode) for identifier, mode in db.execute("SELECT id, mode FROM rate_limit_retries")}
    queues = defaultdict(deque)
    for group in groups:
        identifier = group["id"]
        queue = queues[urlsplit(group["url"]).hostname]
        if identifier not in completed:
            queue.append(("check", group))
        else:
            if identifier not in reviewed and needs_manifest_review(group, completed[identifier]):
                queue.append(("manifest", group))
            if (identifier, "check") not in retried and needs_rate_limit_retry(group, completed[identifier]):
                queue.append(("retry_check", group))
            if (identifier in reviewed and (identifier, "manifest") not in retried
                    and needs_rate_limit_retry(group, reviewed[identifier])):
                queue.append(("retry_manifest", group))
    queues = {host: queue for host, queue in queues.items() if queue}
    hosts = deque(sorted(queues, key=lambda x: x or ""))
    active = {}
    with ThreadPoolExecutor(max_workers=workers) as executor:
        while hosts or active:
            while hosts and len(active) < workers:
                host = hosts.popleft()
                mode, group = queues[host].popleft()
                action = probe if mode in ("check", "retry_check") else probe_manifest
                active[executor.submit(action, group["url"])] = (host, group, mode)
            if not active:
                break
            done, _ = wait(active, return_when=FIRST_COMPLETED)
            for future in done:
                host, group, mode = active.pop(future)
                identifier = group["id"]
                result = future.result()
                serialized = json.dumps(result, ensure_ascii=False, sort_keys=True)
                if mode in ("retry_check", "retry_manifest"):
                    db.execute("INSERT INTO rate_limit_retries VALUES (?, ?, ?)",
                               (identifier, mode.removeprefix("retry_"), serialized))
                else:
                    table = "checks" if mode == "check" else "manifest_reviews"
                    db.execute(f"INSERT INTO {table} VALUES (?, ?)", (identifier, serialized))
                    if needs_rate_limit_retry(group, result):
                        queues[host].append(("retry_" + mode, group))
                for hop in result.get("redirects", []):
                    if "backoff_strikes" in hop:
                        db.execute("INSERT INTO host_cooldowns(id, not_before, strikes) VALUES (?, ?, ?) "
                                   "ON CONFLICT(id) DO UPDATE SET not_before = max(not_before, excluded.not_before), "
                                   "strikes = excluded.strikes",
                                   (hop["host_id"], hop.get("retry_after_until", 0), hop["backoff_strikes"]))
                db.commit()
                total = db.execute("SELECT (SELECT count(*) FROM checks) + "
                                   "(SELECT count(*) FROM manifest_reviews) + "
                                   "(SELECT count(*) FROM rate_limit_retries)").fetchone()[0]
                if checkpoint and total % 1000 == 0:
                    checkpoint()
                if queues[host]:
                    hosts.append(host)
    return db.execute("SELECT count(*) FROM checks").fetchone()[0]


def export(rows, checks, superseded, recovery, previous, output, reviews=None, retries=None):
    reviews = reviews or {}
    retries = retries or {}
    for row in rows:
        key, _ = comparison_url(row["url"])
        result = checks.get(digest(key.encode())) if key else None
        if not result:
            continue
        row["recovery_check_id"] = digest(key.encode())
        identifier = digest(key.encode())
        evidence = next((item for item in (result, reviews.get(identifier), retries.get((identifier, "check")),
                                           retries.get((identifier, "manifest"))) if item and item.get("type")), None)
        if evidence and evidence["type"] and not row["quarantine_reasons"]:
            row["classification_before_recovery"] = {
                field: row[field] for field in ("type", "classification", "confidence", "verification")}
            row["type"] = evidence["type"]
            row["classification"] = "confirmed"
            row["confidence"] = "high"
            row["verification"] = "verified"
            row["evidence"].append({
                "basis": evidence.get("evidence_basis", "verified_video_track" if evidence["type"] == "tv"
                                      else "verified_audio_only_tracks"),
                "kind": evidence["type"], "reason": evidence.get("classification_reason", evidence["reason"])})
    groups, classified, review, structural, comparisons, stats = consolidate(rows)
    for group in groups:
        result = checks.get(group["id"])
        if result:
            group["availability"] = result["availability"]
            group["technical_checks"].append(result)
        if group["id"] in reviews:
            group["technical_checks"].append(reviews[group["id"]])
        for mode in ("check", "manifest"):
            retry = retries.get((group["id"], mode))
            if retry:
                group["technical_checks"].append(retry)
                if mode == "check" and retry.get("availability"):
                    group["availability"] = retry["availability"]
    classified.sort(key=lambda g: ((g["name"] or g["presentation"]["name"] or "").casefold(), g["id"]))
    destinations = {}
    for group in classified + review:
        destination = group["type"] if group["type"] else "classification_quarantine"
        for identifier in group["eligible_occurrence_ids"]:
            destinations[identifier] = {"destination": destination, "transmission_id": group["id"]}
    for row in structural:
        key, _ = comparison_url(row["url"])
        destinations[row["trace_id"]] = {"destination": "structural_quarantine",
                                         "transmission_id": digest(key.encode()) if key else None}
    if len(destinations) != len(rows):
        raise ValueError("Las apariciones no concilian con sus destinos")
    for directory in ("categories/tv", "categories/radio", "quarantine", "traceability", "analysis", "reports"):
        prepare_directory(output / directory)
    for kind in ("tv", "radio"):
        entries = [item for item in classified if item["type"] == kind]
        write_json(output / f"categories/{kind}/{kind}.json", entries)
        write_m3u(output / f"categories/{kind}/{kind}.m3u",
                  [{**entry, **entry["presentation"]} for entry in entries])
    write_json(output / "quarantine/classification.json", review)
    write_json(output / "quarantine/structural.json", structural)
    write_json(output / "quarantine/recovered_pending.json", [
        group for group in review if checks.get(group["id"], {}).get("availability") == "available"])
    appearances = [{**row, **destinations[row["trace_id"]]} for row in rows]
    write_json(output / "traceability/appearances.json", appearances)
    write_json(output / "traceability/url-comparison.json", comparisons)
    alternatives, _ = load_private(previous / "traceability/alternative-addresses.json")
    write_json(output / "traceability/alternative-addresses.json", alternatives)
    write_json(output / "traceability/conflicts.json", [
        {"transmission_id": group["id"], "conflicts": group["conflicts"],
         "occurrence_ids": group["occurrence_ids"]} for group in groups if group["conflicts"]])
    write_json(output / "traceability/playback-tests.json", checks)
    write_json(output / "traceability/manifest-reviews.json", reviews)
    write_json(output / "traceability/rate-limit-retries.json", [
        {"transmission_id": identifier, "method": mode, "result": result}
        for (identifier, mode), result in sorted(retries.items())])
    write_json(output / "traceability/playback-test-history.json", superseded)
    history, _ = load_private(previous / "analysis/historical-occurrences.json")
    write_json(output / "traceability/source-history.json", history)
    retained = {}
    for name in ("source_inventory.json", "source_lists.json", "snapshots.json",
                 "input_hashes.json", "reduced-references.json"):
        value, _ = load_private(previous / "analysis" / name)
        retained[name] = value
        write_json(output / "analysis" / name, value)
    stats.update({"individual_checks": len(checks), "unprocessed_url_groups": len(groups) - len(checks),
                  "checks_by_method": dict(Counter(item["method"] for item in checks.values())),
                  "checks_by_availability": dict(Counter(item["availability"] for item in checks.values())),
                  "manifest_reviews": len(reviews),
                  "manifest_reviews_pending": sum(
                      group["id"] in checks and group["id"] not in reviews
                      and needs_manifest_review(group, checks[group["id"]]) for group in groups),
                  "rate_limit_retries": len(retries),
                  "rate_limit_retries_pending": sum(
                      (group["id"] in checks and (group["id"], "check") not in retries
                       and needs_rate_limit_retry(group, checks[group["id"]]))
                      + (group["id"] in reviews and (group["id"], "manifest") not in retries
                         and needs_rate_limit_retry(group, reviews[group["id"]])) for group in groups),
                  "rate_limit_retries_still_limited": sum(
                      any(hop.get("http_status") == 429 for hop in item.get("redirects", []))
                      for item in retries.values()),
                  "hash_recovery": recovery, "output_contains_sensitive_urls": True,
                  "playback_confirmed": False})
    stats["inventory"] = write_inventory_outputs(
        output, appearances, groups, classified, structural, comparisons,
        retained["source_inventory.json"], retained["source_lists.json"],
        retained["reduced-references.json"], alternatives, stats)
    write_json(output / "reports/final-reconciliation.json", stats)
    report = output / "reports/final-summary.md"
    if report.is_symlink():
        raise ValueError("El informe es un enlace simbólico")
    report.write_text("# Recuperación privada por URL\n\n"
                      "Las pruebas parciales no confirman reproducción. Las URL sensibles "
                      "no se solicitan por red. El resultado solo es completo si no hay "
                      "grupos sin procesar, revisiones de manifiestos ni reintentos pendientes.\n\n```json\n" +
                      json.dumps(stats, ensure_ascii=False, indent=2, sort_keys=True) + "\n```\n",
                      encoding="utf-8")
    report.chmod(0o600)
    return stats


def snapshot(db, rows, recovery, previous, output):
    db.execute("BEGIN")
    try:
        checks = {identifier: json.loads(result) for identifier, result in db.execute("SELECT id, result FROM checks")}
        reviews = {identifier: json.loads(result) for identifier, result in db.execute("SELECT id, result FROM manifest_reviews")}
        retries = {(identifier, mode): json.loads(result) for identifier, mode, result
                   in db.execute("SELECT id, mode, result FROM rate_limit_retries")}
        superseded = [{"id": identifier, "result": json.loads(result), "reason": reason}
                      for identifier, result, reason in db.execute("SELECT id, result, reason FROM superseded_checks")]
    finally:
        db.rollback()
    stats = export(copy.deepcopy(rows), checks, superseded, recovery, previous, output, reviews, retries)
    return stats, checks, superseded, reviews, retries


def verify_output(output, stats):
    appearances, _ = load_private(output / "traceability/appearances.json")
    if len(appearances) != stats["appearances"] or len({row["trace_id"] for row in appearances}) != len(appearances):
        raise ValueError("La trazabilidad no concilia")
    if stats["appearances"] != (stats["clean_transmissions"] + stats["absorbed_clean_appearances"]
                                + stats["classification_quarantine_appearances"]
                                + stats["structural_quarantine_appearances"]):
        raise ValueError("La conciliación de apariciones ha fallado")
    seen = set()
    for kind in ("tv", "radio"):
        entries, _ = load_private(output / f"categories/{kind}/{kind}.json")
        playlist = output / f"categories/{kind}/{kind}.m3u"
        if playlist.is_symlink() or playlist.stat().st_uid != os.getuid() or playlist.stat().st_mode & 0o077:
            raise ValueError("Una lista M3U no es privada")
        m3u = m3u_records(playlist.read_bytes())
        if [item["url"] for item in entries] != [item["url"] for item in m3u]:
            raise ValueError("El JSON y el M3U no coinciden")
        for item in entries:
            if item["type"] != kind or item["id"] in seen or not valid_url(item["url"]):
                raise ValueError("Una lista contiene una fuente inválida o duplicada")
            seen.add(item["id"])
    inventory, _ = load_private(output / "inventory/all_appearances.json")
    all_ids = {row["trace_id"] for row in inventory}
    if len(all_ids) != len(inventory) or len(inventory) != stats["inventory"]["all_appearances"]:
        raise ValueError("El inventario maestro no concilia las apariciones")
    unique_urls, _ = load_private(output / "inventory/all_unique_urls.json")
    indexed = {item["url"]: set(item["occurrence_ids"]) for item in unique_urls}
    if len(indexed) != len(unique_urls) or len(indexed) != stats["inventory"]["exact_original_urls"]:
        raise ValueError("El inventario maestro no concilia las URL exactas")
    for row in inventory:
        if row.get("url") and row["trace_id"] not in indexed.get(row["url"], set()):
            raise ValueError("Una aparición no está enlazada a su URL original")
        if row.get("source_role") == "isolated_historical_reference":
            alternatives = row["original"].get("streamAlternatives")
            if isinstance(alternatives, list):
                for item in alternatives:
                    if (isinstance(item, dict) and item.get("url")
                            and row["trace_id"] not in indexed.get(item["url"], set())):
                        raise ValueError("Una dirección alternativa no está enlazada a su aparición")
    master, _ = load_private(output / "catalog/master_inventory.json")
    sources = master["canonical_sources"] + master["isolated_reference_only_sources"]
    source_ids = {item["id"] for item in sources}
    if len(source_ids) != len(sources) or len(source_ids) != stats["inventory"]["safe_normalized_urls"]:
        raise ValueError("El catálogo maestro no concilia las fuentes por URL")
    covered = {trace for item in master["canonical_sources"] for trace in item["occurrence_ids"]}
    covered.update(row["trace_id"] for row in master["structural_appearances"])
    covered.update(row["trace_id"] for row in master["isolated_reference_appearances"])
    if covered != all_ids:
        raise ValueError("El catálogo maestro no conserva todas las apariciones")
    observation_ids = source_ids | {item["id"] for item in unique_urls if not item["valid"]}
    for name in ("http_observations.json", "media_identification.json", "persistence_results.json",
                 "availability_status.json"):
        evidence, _ = load_private(output / "analysis" / name)
        if len(evidence) != len(observation_ids) or {item["transmission_id"] for item in evidence} != observation_ids:
            raise ValueError("Falta evidencia o estado para alguna fuente")
    return sorted(str(path.relative_to(output)) for path in output.rglob("*")
                  if path.is_file() and path.name not in ("checks.sqlite", "checks.sqlite-journal",
                                                          "checks.sqlite-wal", "checks.sqlite-shm"))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--previous", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--project", required=True, type=Path)
    parser.add_argument("--workers", type=int, default=24)
    parser.add_argument("--export-only", action="store_true")
    args = parser.parse_args()
    if not 1 <= args.workers <= 32:
        parser.error("--workers debe estar entre 1 y 32")
    os.umask(0o077)
    previous = private_root(args.previous, args.project.resolve())
    output = private_root(args.output, args.project.resolve())
    if output == previous or output in previous.parents or previous in output.parents:
        raise ValueError("La salida debe estar separada de los resultados anteriores")
    rows, rows_hash = load_private(previous / "traceability/appearances.json")
    retain_nameless_sources(rows)
    inventory, inventory_hash = load_private(previous / "analysis/source_inventory.json")
    history, history_hash = load_private(previous / "analysis/historical-occurrences.json")
    recovery = search_hashes(rows, history, inventory)
    groups, _, _, _, _, _ = consolidate(rows)
    with closing(open_state(output, digest((rows_hash + inventory_hash + history_hash).encode()))) as db:
        if not args.export_only:
            preserve_legacy_cooldowns(groups, db)
            process(groups, db, args.workers, lambda: snapshot(db, rows, recovery, previous, output))
        stats, checks, superseded, reviews, retries = snapshot(db, rows, recovery, previous, output)
        paths = verify_output(output, stats)
        hashes = {path: digest((output / path).read_bytes()) for path in paths}
        export(copy.deepcopy(rows), checks, superseded, recovery, previous, output, reviews, retries)
        if hashes != {path: digest((output / path).read_bytes()) for path in paths}:
            raise ValueError("La exportación no es reproducible")
    print(json.dumps({key: stats[key] for key in ("appearances", "individual_checks",
          "unprocessed_url_groups", "manifest_reviews", "manifest_reviews_pending", "rate_limit_retries",
          "rate_limit_retries_pending", "tv_transmissions", "radio_transmissions",
          "classification_quarantine_appearances", "structural_quarantine_appearances")}))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError, sqlite3.Error) as error:
        print(f"No se pudo completar el procesamiento: {type(error).__name__}", file=sys.stderr)
        sys.exit(1)
