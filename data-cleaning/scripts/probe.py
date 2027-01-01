#!/usr/bin/env python3
"""Muestreo limitado de streams, sin redirecciones ni descarga de listas."""

import argparse
from datetime import datetime, timezone
import http.client
import ipaddress
import json
import os
from pathlib import Path
import socket
import ssl
import sys
import time
from urllib.parse import urlsplit

from clean import digest, private_root, sensitive_url, valid_url


def probe(url):
    now = datetime.now(timezone.utc).isoformat()
    result = {"checked_at": now, "http_status": None, "content_type": None,
              "format_identified": False, "manifest_valid": False, "segment_accessible": False,
              "manifest_header": False, "format": None, "audio_tracks": None, "video_tracks": None, "accessible": False,
              "outcome": "deferred", "error": None, "source_table": "python_probe"}
    try:
        parsed = urlsplit(url)
        if not valid_url(url) or sensitive_url(url):
            result["error"] = "sensitive_or_invalid_destination_not_attempted"
            return result
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        addresses = sorted({row[4][0] for row in socket.getaddrinfo(
            parsed.hostname, port, type=socket.SOCK_STREAM)})
        if not addresses or any(not ipaddress.ip_address(addr).is_global for addr in addresses):
            result["error"] = "non_public_destination"
            return result
        sock = socket.create_connection((addresses[0], port), timeout=5)
        try:
            if parsed.scheme == "https":
                sock = ssl.create_default_context().wrap_socket(sock, server_hostname=parsed.hostname)
            conn = http.client.HTTPConnection(parsed.hostname, port, timeout=5)
            conn.sock = sock
            path = parsed.path or "/"
            if parsed.query:
                path += "?" + parsed.query
            conn.request("GET", path, headers={"Range": "bytes=0-65535", "Accept-Encoding": "identity",
                                               "User-Agent": "M3UA-local-audit/1.0", "Connection": "close"})
            response = conn.getresponse()
            body = response.read1(65536)
            mime = response.getheader("Content-Type", "").split(";", 1)[0].strip().lower() or None
            manifest = body.lstrip(b"\xef\xbb\xbf \t\r\n").startswith(b"#EXTM3U")
            media = bool(body) and bool(mime and (mime.startswith(("audio/", "video/")) or
                                                   mime in ("application/dash+xml",)))
            compatible = manifest or media
            result.update(http_status=response.status, content_type=mime,
                          accessible=response.status in (200, 206), format_identified=compatible,
                          manifest_header=manifest, format="hls" if manifest else "dash" if mime == "application/dash+xml" else None,
                          outcome="technical_media" if compatible else "technical_failure",
                          error=None if compatible else "response_not_identified")
        finally:
            sock.close()
    except (OSError, ssl.SSLError, http.client.HTTPException, ValueError, UnicodeError) as error:
        result.update(outcome="technical_failure" if isinstance(error, (TimeoutError, socket.gaierror)) else "deferred",
                      error=type(error).__name__)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, required=True, help="JSON privado de registros")
    parser.add_argument("--output", type=Path, required=True, help="Archivo nuevo de evidencia privada")
    parser.add_argument("--project", type=Path, required=True)
    parser.add_argument("--limit", type=int, required=True)
    args = parser.parse_args()
    if not 1 <= args.limit <= 100:
        parser.error("--limit debe estar entre 1 y 100")
    root = private_root(args.output.parent, args.project.resolve())
    if args.input.resolve() == args.output.resolve():
        parser.error("La salida no puede sobrescribir la entrada")
    data = json.loads(args.input.read_text(encoding="utf-8"))
    checks = {}
    hosts = set()
    for row in data:
        url = row.get("url", "")
        if not valid_url(url):
            continue
        host = urlsplit(url).hostname
        if host in hosts:
            continue
        hosts.add(host)
        checks[digest(url.encode())] = probe(url)
        if len(checks) >= args.limit:
            break
        time.sleep(1)
    fd = os.open(root / args.output.name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as file:
        json.dump(checks, file, ensure_ascii=False, indent=2, sort_keys=True)
        file.write("\n")
    print(f"Comprobaciones técnicas guardadas: {len(checks)}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, json.JSONDecodeError) as error:
        print(f"No se pudo completar el muestreo: {type(error).__name__}", file=sys.stderr)
        sys.exit(1)
