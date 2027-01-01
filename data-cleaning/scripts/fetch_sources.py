#!/usr/bin/env python3
"""Captura fuentes configuradas y copias históricas en un directorio privado."""

import argparse
from contextlib import closing
from datetime import datetime, timezone
import hashlib
import http.client
import ipaddress
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import ssl
import stat
import sys
import tempfile
import time
from urllib.parse import quote, urljoin, urlsplit, urlunsplit

from consolidate_urls import prepare_directory
from recover import retry_after_seconds, safe_network_url
from source_config import DEFAULT_ENV, load_config


MAX_BYTES = 64 * 1024 * 1024
PER_HOST_SECONDS = 1.0
ROOT = Path(__file__).resolve().parents[2]


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def private_directory(path):
    path = Path(path).resolve()
    if not path.is_dir() or path.stat().st_uid != os.getuid() or stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise ValueError("El destino debe existir, pertenecer al usuario y ser privado")
    if path == ROOT or ROOT in path.parents:
        raise ValueError("El destino físico debe estar fuera del proyecto")
    return path


def atomic_write(path, data):
    fd, temporary = tempfile.mkstemp(prefix=".capture-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as file:
            file.write(data)
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def write_manifest(path, manifest):
    atomic_write(path, (json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode())


def playlist_kind(body):
    text = body.removeprefix(b"\xef\xbb\xbf").lstrip()
    if text.startswith(b"#PLAYLISTV"):
        return "raiser_playlist"
    if not text.startswith(b"#EXTM3U"):
        return "not_m3u"
    if any(tag in text.upper() for tag in (b"#EXT-X-TARGETDURATION:", b"#EXT-X-STREAM-INF:",
                                            b"#EXT-X-MEDIA-SEQUENCE:")):
        return "hls_manifest"
    return "m3u_playlist"


def next_action(status, http_status=None):
    if status == "not_configured":
        return "Confirmar si esta fuente debe tener una URL; no inventar una dirección."
    if status == "disabled_not_requested":
        return "Solicitar explícitamente la captura de fuentes desactivadas."
    if status in ("rate_limited", "server_backoff"):
        return "Esperar hasta retry_after y reanudar sin cambiar de origen."
    if status == "http_error" and http_status in (401, 403):
        return "Comprobar autorización con el proveedor; no eludir controles."
    if status == "http_error" and http_status in (404, 410):
        return "Comprobar la dirección original con el proveedor."
    if status == "non_playlist":
        return "Revisar el contenido guardado: no es una lista M3U."
    if status == "revision_mismatch":
        return "La huella difiere de la revisión fijada; comprobar la fuente antes de utilizarla."
    if status == "redirect_loop":
        return "Consultar al proveedor: la dirección devuelve una redirección circular."
    if status in ("blocked_sensitive_or_invalid_url", "blocked_non_public_destination"):
        return "Revisar la dirección y su destino de forma segura."
    if status not in ("downloaded", "in_progress"):
        return "Revisar el error registrado y reintentar cuando proceda."
    return None


def host_key(host):
    return host.lower().removeprefix("www.")


def pinned_vod_revisions():
    text = (ROOT / "src/backend/services/vodCatalog.ts").read_text(encoding="utf-8")
    result = {}
    for source_id, url_name, hash_name in (
        ("cinema", "sourceUrl", "sourceSha256"),
        ("raiseryt", "raiserUrl", "raiserSha256"),
    ):
        url = re.search(rf"const {url_name} = '([^']+)';", text)
        digest = re.search(rf"const {hash_name} = '([0-9a-f]{{64}})';", text)
        if not url or not digest:
            raise ValueError(f"No se encontró la revisión de {source_id}")
        result[source_id] = (url.group(1), digest.group(1))
    return result


def safe_source_url(url):
    if safe_network_url(url):
        return True
    parts = urlsplit(url)
    path = re.sub(r"passion(?=%20|[-_/]|$)", "broadcast", parts.path, flags=re.I)
    if url in {item[0] for item in pinned_vod_revisions().values()}:
        path = re.sub(r"(?<=/)[0-9a-f]{32,40}(?=/)", "publicrevision", path)
    if path == parts.path:
        return False
    return safe_network_url(urlunsplit((parts.scheme, parts.netloc, path, parts.query, parts.fragment)))


def fetch(url, host_limits, host_strikes, last_request):
    redirects = []
    current = url
    visited = set()
    for _ in range(6):
        if not safe_source_url(current):
            return {"status": "blocked_sensitive_or_invalid_url", "redirects": redirects}, None
        if current in visited:
            return {"status": "redirect_loop", "redirects": redirects}, None
        visited.add(current)
        parsed = urlsplit(current)
        host = parsed.hostname
        key = host_key(host)
        now = time.time()
        if host_limits.get(key, 0) > now:
            return {"status": "rate_limited", "retry_after": host_limits[key], "redirects": redirects}, None
        delay = last_request.get(key, 0) + PER_HOST_SECONDS - time.monotonic()
        if delay > 0:
            time.sleep(delay)
        last_request[key] = time.monotonic()
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        try:
            addresses = sorted({entry[4][0] for entry in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)})
            if not addresses or any(not ipaddress.ip_address(addr).is_global for addr in addresses):
                return {"status": "blocked_non_public_destination", "redirects": redirects}, None
            sock = None
            for address in addresses:
                try:
                    sock = socket.create_connection((address, port), timeout=15)
                    break
                except OSError:
                    continue
            if sock is None:
                raise ConnectionError("No se pudo conectar")
            try:
                if parsed.scheme == "https":
                    sock = ssl.create_default_context().wrap_socket(sock, server_hostname=host)
                conn = http.client.HTTPConnection(host, port, timeout=15)
                conn.sock = sock
                target = quote(parsed.path or "/", safe="/%:@!$&'()*+,;=-._~")
                conn.request("GET", target, headers={
                    "Accept-Encoding": "identity", "User-Agent": "M3UA-source-archive/1.0",
                    "Connection": "close",
                })
                response = conn.getresponse()
                status = response.status
                mime = response.getheader("Content-Type", "").split(";", 1)[0].strip().lower()
                hop = {"http_status": status, "url_sha256": sha256(current.encode()), "url": current}
                redirects.append(hop)
                if status in (429, 503):
                    strikes = host_strikes.get(key, 0) + 1
                    host_strikes[key] = strikes
                    delay = max(min(60 * 2 ** min(strikes - 1, 6), 3600),
                                retry_after_seconds(response.getheader("Retry-After", "")))
                    host_limits[key] = max(host_limits.get(key, 0), time.time() + delay)
                    return {"status": "rate_limited" if status == 429 else "server_backoff",
                            "http_status": status, "retry_after": host_limits[key], "redirects": redirects}, None
                host_strikes[key] = 0
                if status in (301, 302, 303, 307, 308):
                    location = response.getheader("Location")
                    if not location:
                        return {"status": "redirect_without_location", "redirects": redirects}, None
                    current = urljoin(current, location)
                    continue
                if status != 200:
                    return {"status": "http_error", "http_status": status, "redirects": redirects}, None
                length = response.getheader("Content-Length")
                if length and length.isdecimal() and int(length) > MAX_BYTES:
                    return {"status": "response_too_large", "http_status": status, "redirects": redirects}, None
                body = response.read(MAX_BYTES + 1)
                if len(body) > MAX_BYTES:
                    return {"status": "response_too_large", "http_status": status, "redirects": redirects}, None
                if length and length.isdecimal() and len(body) != int(length):
                    return {"status": "incomplete_response", "http_status": status, "redirects": redirects}, None
                return {"status": "downloaded", "http_status": status, "content_type": mime,
                        "redirects": redirects, "bytes": len(body)}, body
            finally:
                sock.close()
        except (OSError, ssl.SSLError, http.client.HTTPException, ValueError) as error:
            return {"status": "network_error", "error_type": type(error).__name__, "redirects": redirects}, None
    return {"status": "redirect_limit", "redirects": redirects}, None


def save_content(directory, name, data):
    path = directory / name
    digest = sha256(data)
    if path.exists():
        if path.is_symlink() or sha256(path.read_bytes()) != digest:
            raise ValueError("Una captura existente no coincide; no se sobrescribió")
    else:
        atomic_write(path, data)
    return {"file": str(path.relative_to(directory.parent)), "sha256": digest, "bytes": len(data)}


def copy_existing(config, output, manifest, manifest_path):
    directory = output / "local"
    prepare_directory(directory)
    for key, name in (("SOURCE_ORIGINAL_LOCAL_PATH", "original.m3u"),
                      ("SOURCE_ORIGINAL_BACKUP_PATH", "backup.m3u")):
        value = config["paths"][key]
        if not value:
            manifest["local"][key] = {"status": "not_configured"}
        else:
            path = Path(value)
            if not path.is_absolute():
                path = ROOT / path
            if not path.is_file():
                manifest["local"][key] = {"status": "not_found"}
            else:
                data = path.read_bytes()
                manifest["local"][key] = {
                    "status": "copied", "kind": playlist_kind(data), "configured_path": value,
                    **save_content(directory, name, data),
                }
        write_manifest(manifest_path, manifest)


def copy_history(inventory_path, output, manifest, manifest_path):
    inventory_path = Path(inventory_path)
    info = inventory_path.stat()
    if inventory_path.is_symlink() or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077:
        raise ValueError("El inventario histórico debe ser un archivo privado")
    inventory_bytes = inventory_path.read_bytes()
    inventory = json.loads(inventory_bytes)
    if not isinstance(inventory, list):
        raise ValueError("Inventario histórico inválido")
    backup_dir = output / "historical-copies"
    captures_dir = output / "historical-captures"
    prepare_directory(backup_dir)
    prepare_directory(captures_dir)
    manifest["historical_inventory_sha256"] = sha256(inventory_bytes)
    manifest["historical_copies"] = []
    manifest["historical_captures"] = []
    seen_captures = set()
    for index, item in enumerate(inventory):
        path = Path(item["private_copy"])
        if path.is_symlink() or not path.is_file() or path.stat().st_uid != os.getuid() or path.stat().st_mode & 0o077:
            raise ValueError(f"Copia histórica {index + 1} no disponible o no privada")
        data = path.read_bytes()
        if sha256(data) != item["sha256"]:
            raise ValueError(f"Huella incorrecta en copia histórica {index + 1}")
        suffix = path.suffix if path.suffix.lower() in (".m3u", ".m3u8", ".json", ".sqlite", ".db") else ".bin"
        copied = save_content(backup_dir, f"{index + 1:03d}-{item['sha256'][:16]}{suffix}", data)
        manifest["historical_copies"].append({
            "index": index + 1, "role": item["role"], "original_path": item["path"], **copied,
        })
        if item["role"] == "sqlite":
            with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
                tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                if {"snapshots", "snapshot_attempts", "sources"}.issubset(tables):
                    for table in ("snapshots", "snapshot_attempts"):
                        for source, checked, outcome, expected, body in db.execute(
                                f"SELECT source_id,checked_at,outcome,content_hash,body FROM {table} WHERE body IS NOT NULL"):
                            body = bytes(body)
                            actual = sha256(body)
                            kind = playlist_kind(body)
                            suffix = ".m3u" if kind != "not_m3u" else ".bin"
                            name = actual + suffix
                            if actual not in seen_captures:
                                save_content(captures_dir, name, body)
                                seen_captures.add(actual)
                            manifest["historical_captures"].append({
                                "source": source, "checked_at": checked, "outcome": outcome,
                                "expected_sha256": expected, "sha256": actual, "hash_valid": actual == expected,
                                "bytes": len(body), "kind": kind, "copy_index": index + 1,
                                "table": table, "file": f"historical-captures/{name}",
                            })
        write_manifest(manifest_path, manifest)


def run(config, output, inventory_path, include_disabled, retry_failed=False):
    output = private_directory(output)
    manifest_path = output / "manifest.json"
    if manifest_path.exists():
        if manifest_path.is_symlink() or manifest_path.stat().st_uid != os.getuid() or manifest_path.stat().st_mode & 0o077:
            raise ValueError("El manifiesto existente no es privado")
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    else:
        manifest = {"version": 1, "sources": {}, "source_attempts": {}, "local": {},
                    "host_limits": {}, "host_strikes": {}}
        write_manifest(manifest_path, manifest)
    manifest.setdefault("source_attempts", {})
    remote = output / "remote"
    prepare_directory(remote)
    copy_existing(config, output, manifest, manifest_path)
    if inventory_path:
        copy_history(inventory_path, output, manifest, manifest_path)
    last_request = {}
    items = [(key, value["url"], value["enabled"]) for key, value in config["sources"].items()]
    items += [(key, value, None) for key, value in config["audit"].items()]
    pinned = pinned_vod_revisions()
    for source_id, url, enabled in items:
        url_hash = sha256(url.encode()) if url else None
        previous = manifest["sources"].get(source_id, {})
        if previous.get("url_sha256") == url_hash and previous.get("status") == "redirect_limit":
            hops = previous.get("redirects", [])
            if len(hops) != len({hop["url_sha256"] for hop in hops}):
                previous["status"] = "redirect_loop"
                previous["action"] = next_action("redirect_loop")
                write_manifest(manifest_path, manifest)
                continue
        if previous.get("url_sha256") == url_hash and previous.get("status") in ("downloaded", "non_playlist", "revision_mismatch"):
            path = output / previous["file"]
            if path.is_symlink() or not path.is_file() or sha256(path.read_bytes()) != previous["sha256"]:
                raise ValueError(f"Captura previa alterada: {source_id}")
            body = path.read_bytes()
            previous["extinf_count"] = sum(line.lstrip().upper().startswith(b"#EXTINF:") for line in body.splitlines())
            if previous["status"] == "non_playlist":
                if b"warning" in body.lower() and b"php" in body.lower():
                    previous["diagnosis"] = "php_warning_response"
                    previous["action"] = "El servidor devolvió advertencias PHP en lugar de la lista; consultar al proveedor."
            write_manifest(manifest_path, manifest)
            if previous["status"] == "downloaded" or not retry_failed:
                continue
        if (previous.get("url_sha256") == url_hash
                and previous.get("status") in ("http_error", "network_error", "redirect_loop",
                                               "redirect_without_location", "response_too_large",
                                               "incomplete_response", "blocked_sensitive_or_invalid_url",
                                               "blocked_non_public_destination")
                and not retry_failed):
            continue
        if previous.get("status") == "not_configured" and not url:
            continue
        if previous:
            manifest["source_attempts"].setdefault(source_id, []).append(previous)
        record = {"enabled_by_default": enabled, "url_sha256": url_hash,
                  "checked_at": datetime.now(timezone.utc).isoformat()}
        if url and safe_source_url(url):
            record["source_url"] = url
        if not url:
            record["status"] = "not_configured"
        elif enabled is False and not include_disabled:
            record["status"] = "disabled_not_requested"
        else:
            record["status"] = "in_progress"
            manifest["sources"][source_id] = record
            write_manifest(manifest_path, manifest)
            result, body = fetch(url, manifest["host_limits"], manifest["host_strikes"], last_request)
            record.update(result)
            if body is not None:
                kind = playlist_kind(body)
                record["kind"] = kind
                record["extinf_count"] = sum(line.lstrip().upper().startswith(b"#EXTINF:") for line in body.splitlines())
                if kind == "not_m3u":
                    record["status"] = "non_playlist"
                    if b"warning" in body.lower() and b"php" in body.lower():
                        record["diagnosis"] = "php_warning_response"
                if source_id in pinned and url == pinned[source_id][0]:
                    record["expected_sha256"] = pinned[source_id][1]
                    record["revision_verified"] = sha256(body) == pinned[source_id][1]
                    if not record["revision_verified"]:
                        record["status"] = "revision_mismatch"
                suffix = ".m3u" if kind != "not_m3u" else ".bin"
                record.update(save_content(remote, f"{source_id}-{sha256(body)[:16]}{suffix}", body))
        record["action"] = next_action(record["status"], record.get("http_status"))
        if record.get("diagnosis") == "php_warning_response":
            record["action"] = "El servidor devolvió advertencias PHP en lugar de la lista; consultar al proveedor."
        if source_id == "manual" and record["status"] == "not_configured":
            record["action"] = "La fuente es manual y no tiene URL registrada."
        manifest["sources"][source_id] = record
        write_manifest(manifest_path, manifest)
    hashes = {}
    for source_id, record in manifest["sources"].items():
        if record.get("status") == "downloaded":
            hashes.setdefault(record["sha256"], []).append(source_id)
    manifest["duplicate_content_groups"] = [
        {"sha256": digest, "sources": sorted(ids)} for digest, ids in sorted(hashes.items()) if len(ids) > 1
    ]
    write_manifest(manifest_path, manifest)
    return manifest


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--inventory", type=Path)
    parser.add_argument("--env-file", type=Path, default=DEFAULT_ENV)
    parser.add_argument("--all", action="store_true", help="Capturar también fuentes desactivadas")
    parser.add_argument("--retry-failed", action="store_true")
    args = parser.parse_args(argv)
    os.umask(0o077)
    manifest = run(load_config(args.env_file), args.output, args.inventory, args.all, args.retry_failed)
    counts = {}
    for item in manifest["sources"].values():
        counts[item["status"]] = counts.get(item["status"], 0) + 1
    print(json.dumps({"sources": counts, "local": len(manifest["local"]),
                      "historical_copies": len(manifest.get("historical_copies", [])),
                      "historical_capture_records": len(manifest.get("historical_captures", []))}, sort_keys=True))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError, sqlite3.Error) as error:
        print(f"No se pudo completar la captura: {type(error).__name__}", file=sys.stderr)
        sys.exit(1)
