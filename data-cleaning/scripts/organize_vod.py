#!/usr/bin/env python3
"""Build a VOD-only catalog from the saved VOD inventory and source evidence."""

import argparse
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
import csv
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
from urllib.parse import unquote, urlsplit

from clean import digest, m3u_records, valid_url
from quarantine_recovery import bounded_http_check
from quarantine_revision import _mask_url, safety_reasons
from recover import safe_network_url


ROOT = Path(__file__).resolve().parents[1]
FINAL = ROOT / "delivery" / "final"
OUTPUT = FINAL / "vod_organization"
BACKUP = OUTPUT / "originals_backup"
SOURCE_ROOT = ROOT / "data" / "raw" / "sources"
REMOTE_ROOT = SOURCE_ROOT / "remote"

REQUIRED_OUTPUTS = (
    "VOD_PELICULAS.json",
    "VOD_SERIES.json",
    "VOD_TEMPORADAS.json",
    "VOD_EPISODIOS.json",
    "VOD_CATALOGO_COMPLETO.json",
    "VOD_INVENTARIO.csv",
    "VOD_PENDIENTES.csv",
    "VOD_INCIDENCIAS.csv",
    "VOD_URL_RESULTADOS.json",
    "VOD_RECUPERACION_RESUMEN.json",
    "VOD_SHA256SUMS.txt",
)
CHECKPOINT_NAME = "VOD_URL_CHECKPOINT.json"
NON_VOD_FILES = (
    "TV.json", "TV.m3u", "TV_24_7.json", "TV_24_7.m3u",
    "RADIO.json", "RADIO.m3u",
)
YEAR_RE = re.compile(r"(?<!\d)(?:19\d{2}|20\d{2})(?!\d)")
SEASON_TITLE_RE = re.compile(r"\b(?:temporada|season|temp\.?)\s*(\d{1,2})\b", re.I)
SEASON_EP_RE = re.compile(r"\bT\s*(\d{1,2})\s*\|\s*(?:EP\s*)?(\d{1,3})L?\b", re.I)
SEASON_SPECIAL_RE = re.compile(r"\bT\s*(\d{1,2})\s*\|\s*(?:ESPECIAL|SPECIAL)\b", re.I)
SXXEXX_RE = re.compile(r"\bS\s*(\d{1,2})\s*[-._ ]?\s*E\s*(\d{1,3})\b", re.I)
TXXEXX_RE = re.compile(r"\bT\s*(\d{1,2})\s*[-._ ]?\s*E\s*(\d{1,3})\b", re.I)
EP_RE = re.compile(r"\b(?:EP|EPISODIO|EPISÓDIO|EPISODE)\s*[-._ ]?\s*(\d{1,4})\b", re.I)
E_RE = re.compile(r"(?:^|[-_.\s])E\s*(\d{1,3})\b", re.I)
SPECIAL_RE = re.compile(r"\b(?:EP\s*FINAL|EPISODIO\s*ESPECIAL|ESPECIAL)\b", re.I)
LIVE_PATH_RE = re.compile(r"(?:^|/)(?:live|linear|channels?)(?:/|$)", re.I)
LIVE_NAME_RE = re.compile(r"\b(?:live\s*tv|linear\s*channel|canal\s*en\s*vivo|24\s*/\s*7)\b", re.I)
MOVIE_WORD_RE = re.compile(
    r"\b(?:la\s+pel[ií]cula|the\s+movie|filme|movie|film)\b", re.I
)
VOD_GROUP_MARKERS = (
    "vod", "movie", "film", "pelicula", "filme", "cinema", "document",
    "serie", "series", "seriado", "episode", "episodio", "season", "temporada",
)
CHECK_TIMEOUT_SECONDS = 15
CHECK_RATE_SECONDS = 1.0
HOST_LIMIT_LOCK = threading.Lock()
HOST_NEXT_REQUEST = {}


def _norm(value):
    value = unicodedata.normalize("NFKD", str(value or "").casefold())
    return " ".join("".join(c for c in value if not unicodedata.combining(c)).split())


def _json_text(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _csv_safe(value):
    if value is None:
        return ""
    value = str(value)
    if value.startswith(("\t", "\r", "\n")) or value.lstrip(" \t\r\n").startswith(
            ("=", "+", "-", "@")):
        return "'" + value
    return value


def _write_json(path, value, replace=False):
    path = Path(path)
    if path.is_symlink() or (path.exists() and not replace):
        raise ValueError(f"No se sobrescribe una salida VOD existente: {path.name}")
    fd, temp_name = tempfile.mkstemp(prefix=".vod-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as file:
            json.dump(value, file, ensure_ascii=False, sort_keys=True, indent=2)
            file.write("\n")
        os.chmod(temp_name, 0o644)
        os.replace(temp_name, path)
    except Exception:
        if os.path.exists(temp_name):
            os.unlink(temp_name)
        raise


def _write_csv(path, fieldnames, rows):
    if path.exists() or path.is_symlink():
        raise ValueError(f"No se sobrescribe una salida VOD existente: {path.name}")
    with path.open("w", encoding="utf-8", newline="") as file:
        writer = csv.DictWriter(file, fieldnames=fieldnames, quoting=csv.QUOTE_ALL)
        writer.writeheader()
        for row in rows:
            writer.writerow({key: _csv_safe(row.get(key)) for key in fieldnames})
    os.chmod(path, 0o644)


def _series_title_from_season(title):
    match = SEASON_TITLE_RE.search(title or "")
    if not match:
        return None
    parent = (title or "")[:match.start()].strip(" -:|")
    return parent or None


def _parse_episode(row):
    title = str(row.get("title") or row.get("name") or "").strip()
    season = row.get("season")
    episode = row.get("episode")
    episode_label = None

    if season is None:
        match = SEASON_EP_RE.search(title)
        if match:
            season = int(match.group(1))
            episode = episode if episode is not None else int(match.group(2))
        else:
            match = SXXEXX_RE.search(title) or TXXEXX_RE.search(title)
            if match:
                season = int(match.group(1))
                episode = episode if episode is not None else int(match.group(2))
    elif episode is None:
        match = SEASON_EP_RE.search(title) or SXXEXX_RE.search(title) or TXXEXX_RE.search(title)
        if match:
            episode = int(match.group(2))

    if episode is None:
        match = EP_RE.search(title) or E_RE.search(title)
        if match:
            episode = int(match.group(1))

    if episode is None:
        match = SEASON_SPECIAL_RE.search(title)
        if match:
            season = season if season is not None else int(match.group(1))
            episode_label = "SPECIAL"
        elif SPECIAL_RE.search(title):
            episode_label = "SPECIAL"

    if episode is None and episode_label is None:
        match = re.search(r"\b(?:epis[oó]dio|episode)\s*(\d{1,3})\b", title, re.I)
        if match:
            episode = int(match.group(1))

    return season, episode, episode_label


def _is_linear_candidate(row):
    parsed = urlsplit(row["url"])
    path = unquote(parsed.path)
    title_group = f"{row.get('title') or ''} {row.get('name') or ''} {row.get('group_name') or ''}"
    if LIVE_PATH_RE.search(path):
        return True, "explicit_live_or_channel_route"
    if LIVE_NAME_RE.search(title_group) and Path(path).suffix.lower() in (".m3u8", ".mpd"):
        return True, "linear_channel_label_with_stream_manifest"
    return False, None


def classify_vod_record(row, source_record):
    original_kind = row.get("kind") or "other"
    title = str(row.get("title") or row.get("name") or "").strip()
    group = str(row.get("group_name") or source_record.get("group") or "").strip()
    logo = source_record.get("logo") or ""
    logo_path = urlsplit(logo).path.casefold() if logo else ""
    extension = Path(urlsplit(row["url"]).path).suffix.casefold()
    linear, linear_reason = _is_linear_candidate(row)
    season_title = SEASON_TITLE_RE.search(title)
    season_number, episode_number, episode_label = _parse_episode(row)

    if linear:
        return {
            "type": "UNKNOWN",
            "reason": "possible_linear_content_excluded_from_vod",
            "evidence": [linear_reason],
            "confidence": "high",
            "season_number": None,
            "episode_number": None,
            "episode_label": None,
            "series_name": row.get("series_name") or None,
        }

    if original_kind == "movie":
        return {
            "type": "MOVIE", "reason": "existing_vod_movie_classification",
            "evidence": ["original_inventory_kind_movie"], "confidence": "high",
            "season_number": None, "episode_number": None, "episode_label": None,
            "series_name": None,
        }

    if original_kind == "episode":
        return {
            "type": "EPISODE", "reason": "existing_episode_metadata",
            "evidence": ["original_inventory_kind_episode", "series_metadata_present"],
            "confidence": "high", "season_number": season_number,
            "episode_number": episode_number, "episode_label": episode_label,
            "series_name": row.get("series_name") or None,
        }

    if original_kind == "series":
        if episode_number is not None or episode_label:
            return {
                "type": "EPISODE", "reason": "episode_identifier_recovered_from_original_title",
                "evidence": ["original_series_group", "explicit_episode_title_or_number"],
                "confidence": "high", "season_number": season_number,
                "episode_number": episode_number, "episode_label": episode_label,
                "series_name": row.get("series_name") or None,
            }
        return {
            "type": "UNKNOWN", "reason": "series_group_without_episode_or_series_entity_identity",
            "evidence": ["original_series_group", "episode_title_not_parseable"],
            "confidence": "low", "season_number": None, "episode_number": None,
            "episode_label": None, "series_name": row.get("series_name") or None,
        }

    if season_title:
        series_name = _series_title_from_season(title) or row.get("series_name") or group or None
        return {
            "type": "SEASON", "reason": "explicit_season_title",
            "evidence": ["season_number_in_original_title"],
            "confidence": "high", "season_number": int(season_title.group(1)),
            "episode_number": None, "episode_label": None,
            "series_name": series_name,
        }

    if "/movies/" in logo_path or "/movie/" in logo_path:
        return {
            "type": "MOVIE", "reason": "original_poster_path_identifies_movie",
            "evidence": ["original_logo_path_movies"], "confidence": "high",
            "season_number": None, "episode_number": None, "episode_label": None,
            "series_name": None,
        }

    if MOVIE_WORD_RE.search(title):
        return {
            "type": "MOVIE", "reason": "explicit_movie_word_in_original_title",
            "evidence": ["explicit_movie_title"], "confidence": "high",
            "season_number": None, "episode_number": None, "episode_label": None,
            "series_name": None,
        }

    year_values = set(YEAR_RE.findall(title))
    if (_norm(group) in ("documentarios", "documentary", "documentaries")
            and len(year_values) == 1 and extension in (".mp4", ".mkv")):
        return {
            "type": "MOVIE", "reason": "standalone_documentary_title_and_year",
            "evidence": ["documentary_group", "explicit_year_in_title", "vod_media_file_extension"],
            "confidence": "medium", "season_number": None, "episode_number": None,
            "episode_label": None, "series_name": None,
        }

    if row.get("source_id") == "dibujos" and group and title:
        return {
            "type": "EPISODE", "reason": (
                "episode_number_recovered_from_original_title"
                if episode_number is not None else "individual_item_in_explicit_series_group"
            ),
            "evidence": (["series_group", "explicit_episode_number"]
                         if episode_number is not None
                         else ["dedicated_cartoon_source", "original_series_group",
                               "distinct_episode_title"]),
            "confidence": "high" if episode_number is not None else "medium",
            "season_number": season_number, "episode_number": episode_number,
            "episode_label": episode_label, "series_name": group,
        }

    return {
        "type": "UNKNOWN", "reason": "insufficient_vod_type_evidence",
        "evidence": ["no_explicit_movie_series_season_or_episode_structure"],
        "confidence": "low", "season_number": None, "episode_number": None,
        "episode_label": None, "series_name": row.get("series_name") or None,
    }


def _extract_year(title, content_type):
    if content_type != "MOVIE":
        return None
    years = sorted(set(YEAR_RE.findall(str(title or ""))))
    return int(years[0]) if len(years) == 1 else None


def _metadata_missing(metadata):
    fields = ("year", "language", "country", "genres", "synopsis", "duration_seconds",
              "poster_url", "external_ids")
    return [field for field in fields if not metadata.get(field)]


def _appearance_record(row, inventory_row, source_record, source_file):
    classification = classify_vod_record(row, source_record)
    attrs = source_record.get("attributes") or {}
    title = str(row.get("title") or row.get("name") or "").strip()
    logo = inventory_row.get("logo") or source_record.get("logo") or ""
    identifier = inventory_row.get("identifier") or source_record.get("identifier") or ""
    language = inventory_row.get("language") or source_record.get("language") or ""
    country = inventory_row.get("country") or source_record.get("country") or ""
    genres = ["documentary"] if _norm(row.get("group_name")) in (
        "documentarios", "documentary", "documentaries"
    ) else []
    external_ids = {}
    for key in ("tvg-id", "imdb-id", "tmdb-id", "imdb_id", "tmdb_id", "id"):
        if attrs.get(key):
            external_ids[key] = attrs[key]

    metadata = {
        "title": title or None,
        "year": _extract_year(title, classification["type"]),
        "language": language or None,
        "country": country or None,
        "genres": genres,
        "synopsis": None,
        "duration_seconds": None,
        "poster_url": logo or None,
        "external_ids": external_ids,
        "original_group": row.get("group_name") or "",
        "original_attributes": attrs,
    }
    metadata["missing_fields"] = _metadata_missing(metadata)

    return {
        "appearance_id": row["appearance_id"],
        "type": classification["type"],
        "original_kind": row.get("kind") or "other",
        "original_classification": classification,
        "title": title or None,
        "year": metadata["year"],
        "series_name": classification["series_name"],
        "season_number": classification["season_number"],
        "episode_number": classification["episode_number"],
        "episode_label": classification["episode_label"],
        "episode_title": title or None if classification["type"] == "EPISODE" else None,
        "series_id": None,
        "season_id": None,
        "url": row["url"],
        "url_sha256": digest(row["url"].encode()),
        "url_check": None,
        "metadata": metadata,
        "provenance": {
            "source_id": row["source_id"],
            "source_sha256": row["source_sha256"],
            "source_file": source_file,
            "ordinal": row["ordinal"],
            "line_number": row["line_number"],
            "original_group_id": row["group_id"],
            "original_appearance_id": row["appearance_id"],
            "historical_matches": [],
        },
        "original": {
            "kind": row.get("kind"),
            "name": row.get("name"),
            "title": row.get("title"),
            "group_name": row.get("group_name"),
            "identifier": row.get("identifier"),
            "language": row.get("language"),
            "country": row.get("country"),
            "season": row.get("season"),
            "episode": row.get("episode"),
            "logo": logo or None,
            "m3u_attributes": attrs,
        },
        "additional_record": row.get("kind") == "other",
        "playback_confirmed": False,
    }


def _read_vod_inputs():
    if not OUTPUT.is_dir() or OUTPUT.is_symlink() or not BACKUP.is_dir():
        raise ValueError("Falta el respaldo previo VOD o la carpeta de entrega")
    for name in REQUIRED_OUTPUTS:
        path = OUTPUT / name
        if path.exists() or path.is_symlink():
            raise ValueError(f"La salida ya existe y no se sobrescribe: {name}")

    source_json = FINAL / "VOD.json"
    final_json = FINAL / "VOD_FINAL.json"
    playlist_path = FINAL / "VOD.m3u"
    data = json.loads(source_json.read_text(encoding="utf-8"))
    if data != json.loads(final_json.read_text(encoding="utf-8")):
        raise ValueError("VOD.json y VOD_FINAL.json no contienen el mismo inventario")
    playlist = m3u_records(playlist_path.read_bytes())
    if len(data) != 8268 or len(playlist) != len(data):
        raise ValueError("El inventario VOD real no coincide con los 8.268 registros de referencia")
    if any(row["malformed"] for row in playlist):
        raise ValueError("VOD.m3u contiene una entrada estructuralmente inválida")
    if [row["url"] for row in data] != [row["url"] for row in playlist]:
        raise ValueError("VOD.m3u no concilia con el orden y las URL de VOD.json")
    if len({row["url"] for row in data}) != 8231:
        raise ValueError("El inventario VOD no concilia con las 8.231 URL únicas")

    with (FINAL / "INVENTARIO_FINAL.csv").open(encoding="utf-8", newline="") as file:
        inventory_rows = {
            row["appearance_id"]: row for row in csv.DictReader(file)
            if row.get("modality") == "on_demand"
        }
    by_id = {row["appearance_id"]: row for row in data}
    if set(inventory_rows) != set(by_id) or len(by_id) != 8268:
        raise ValueError("El inventario CSV no concilia exactamente con las apariciones VOD")
    for appearance_id, row in by_id.items():
        inventory_row = inventory_rows[appearance_id]
        if (inventory_row.get("url_original") != row["url"]
                or inventory_row.get("source_sha256") != row["source_sha256"]):
            raise ValueError("La procedencia CSV de una aparición VOD no concilia")

    source_m3us = {}
    source_paths = {}
    for source_id, source_hash in sorted({
            (row["source_id"], row["source_sha256"]) for row in data}):
        source_file = f"{source_id}-{source_hash[:16]}.m3u"
        path = REMOTE_ROOT / source_file
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"Falta una fuente VOD original: {source_file}")
        body = path.read_bytes()
        if hashlib.sha256(body).hexdigest() != source_hash:
            raise ValueError(f"La huella de la fuente VOD no coincide: {source_file}")
        records = m3u_records(body)
        source_m3us[(source_id, source_hash)] = {
            item["line_number"]: item for item in records
        }
        source_paths[(source_id, source_hash)] = f"data/raw/sources/remote/{source_file}"

    result = []
    for row in data:
        source_key = (row["source_id"], row["source_sha256"])
        source_record = source_m3us[source_key].get(row["line_number"])
        if not source_record or source_record["url"] != row["url"]:
            raise ValueError("No se pudo conciliar una aparición con su línea original exacta")
        result.append(_appearance_record(
            row, inventory_rows[row["appearance_id"]], source_record, source_paths[source_key]))
    if len(result) != 8268:
        raise ValueError("Se perdió una aparición durante la preparación VOD")

    backup_files = {
        "VOD.json": FINAL / "VOD.json",
        "VOD.m3u": FINAL / "VOD.m3u",
        "VOD_FINAL.json": FINAL / "VOD_FINAL.json",
    }
    backup_files.update({
        path.name: path for path in REMOTE_ROOT.glob("*.m3u")
        if path.name.startswith(("animal-crossing-", "cinema-", "dibujos-", "ghibli-",
                                 "jefe-", "mario-", "raiseryt-"))
    })
    for name, original in backup_files.items():
        backup = BACKUP / name
        if (not backup.is_file() or backup.is_symlink()
                or hashlib.sha256(backup.read_bytes()).digest()
                != hashlib.sha256(original.read_bytes()).digest()):
            raise ValueError(f"El respaldo original VOD no concilia: {name}")

    return result, data, source_paths


def _scan_historical_json(value, callback):
    stack = [value]
    while stack:
        item = stack.pop()
        if isinstance(item, dict):
            callback(item)
            stack.extend(item.values())
        elif isinstance(item, list):
            stack.extend(item)


def _historical_review(items):
    by_url = defaultdict(list)
    by_title = defaultdict(list)
    vod_url_hashes = {item["url_sha256"] for item in items}
    for item in items:
        by_url[item["url"]].append(item)
        for key in ("title", "name"):
            normalized = _norm(item["original"].get(key))
            if normalized:
                by_title[normalized].append(item)

    exact_url_matches = 0
    exact_title_vod_candidates = 0
    historical_m3u_records = 0
    historical_json_objects = 0
    historical_alternative_fields = 0
    candidate_links = defaultdict(list)
    non_vod_title_matches = 0
    sqlite_url_hash_matches = set()
    sqlite_exact_url_matches = set()
    sqlite_media_tables_scanned = 0

    def attach(candidate, title, group, url, source_id, filename, checked_at):
        nonlocal exact_url_matches, exact_title_vod_candidates, non_vod_title_matches
        direct = by_url.get(url, []) if url else []
        if direct:
            exact_url_matches += 1
            matches = direct
        else:
            matches = by_title.get(_norm(title), []) if title else []
        if not matches:
            return
        group_text = _norm(group)
        vod_context = any(marker in group_text for marker in VOD_GROUP_MARKERS)
        if not direct and not vod_context:
            non_vod_title_matches += len(matches)
            return
        if not direct:
            exact_title_vod_candidates += 1
        candidate_value = {
            "historical_source_id": source_id,
            "historical_file": filename,
            "historical_checked_at": checked_at,
            "historical_name": title or None,
            "historical_group": group or None,
            "historical_url_sha256": digest(url.encode()) if url else None,
            "same_exact_url": bool(direct),
            "url_redacted": _mask_url(url) if url else None,
        }
        for match in matches:
            candidate_links[match["appearance_id"]].append(candidate_value)

    manifest_path = SOURCE_ROOT / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    seen_copies = set()
    for meta in manifest.get("historical_captures", []):
        if (meta.get("kind") != "m3u_playlist"
                or meta.get("outcome") not in ("valid", "manual_reference")):
            continue
        path = SOURCE_ROOT / meta["file"]
        if not path.is_file() or path.is_symlink():
            continue
        body = path.read_bytes()
        if meta.get("sha256") and hashlib.sha256(body).hexdigest() != meta["sha256"]:
            raise ValueError(f"La huella de una captura M3U histórica no concilia: {path.name}")
        for record in m3u_records(body):
            historical_m3u_records += 1
            attach(record, record["name"], record["group"], record["url"],
                   meta.get("source"), meta["file"], meta.get("checked_at"))

    historical_json_count = 0
    for meta in manifest.get("historical_copies", []):
        if meta.get("role") not in ("other_json", "reduced_reference"):
            continue
        if meta["sha256"] in seen_copies:
            continue
        seen_copies.add(meta["sha256"])
        path = SOURCE_ROOT / meta["file"]
        if not path.is_file() or path.is_symlink():
            continue
        if hashlib.sha256(path.read_bytes()).hexdigest() != meta["sha256"]:
            raise ValueError(f"La huella de un respaldo histórico JSON no concilia: {path.name}")
        try:
            value = json.loads(path.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError):
            continue

        def inspect_json_record(record):
            nonlocal historical_json_objects, historical_alternative_fields
            url = record.get("url") or record.get("streamUrl") or ""
            title = record.get("name") or record.get("originalName") or record.get("title") or ""
            group = record.get("category") or record.get("groupTitle") or record.get("group") or ""
            historical_json_objects += 1
            alternatives = record.get("streamAlternatives")
            if isinstance(alternatives, list):
                historical_alternative_fields += len(alternatives)
                for alt in alternatives:
                    if isinstance(alt, dict):
                        attach(alt, title, group, alt.get("url") or "", meta["file"], meta["file"], None)
            attach(record, title, group, url, meta["file"], meta["file"], None)

        _scan_historical_json(value, inspect_json_record)
        historical_json_count += 1

    for filename in ("backup.m3u", "original.m3u"):
        path = SOURCE_ROOT / "local" / filename
        if not path.is_file() or path.is_symlink():
            continue
        for record in m3u_records(path.read_bytes()):
            historical_m3u_records += 1
            attach(record, record["name"], record["group"], record["url"],
                   "local-" + filename, filename, None)

    inventory_history_matches = 0
    with (FINAL / "APARICIONES_HISTORICAS_RECONCILIADAS.csv").open(
            encoding="utf-8", newline="") as file:
        for row in csv.DictReader(file):
            if row.get("url_original") in by_url:
                inventory_history_matches += 1

    old_results = json.loads((FINAL / "CUARENTENA_HTTP_RESULTADOS.json").read_text(
        encoding="utf-8"))
    old_check_matches = sum(item.get("url") in by_url for item in old_results)

    historical_sqlite_files = 0
    historical_vod_sources = 0
    for meta in manifest.get("historical_copies", []):
        if meta.get("role") != "sqlite":
            continue
        path = SOURCE_ROOT / meta["file"]
        if not path.is_file() or path.is_symlink():
            continue
        historical_sqlite_files += 1
        uri = path.resolve().as_uri() + "?mode=ro&immutable=1"
        with sqlite3.connect(uri, uri=True) as db:
            tables = {row[0] for row in db.execute(
                "SELECT name FROM sqlite_master WHERE type='table'")}
            if "sources" in tables:
                columns = {row[1] for row in db.execute('PRAGMA table_info("sources")')}
                selected = [field for field in ("id", "name", "kind", "scope") if field in columns]
                for source in db.execute(
                        f'SELECT {",".join(selected)} FROM "sources"') if selected else ():
                    source_text = _norm(" ".join(str(value or "") for value in source))
                    if any(marker in source_text for marker in ("vod", "on demand", "cinema", "pelicula")):
                        historical_vod_sources += 1
            for table in sorted(tables):
                quoted_table = '"' + table.replace('"', '""') + '"'
                columns = {row[1] for row in db.execute(
                    f"PRAGMA table_info({quoted_table})")}
                hash_columns = columns.intersection({"url_hash", "url_sha256"})
                url_columns = columns.intersection({
                    "original_url", "normalized_url", "from_url", "to_url",
                })
                if not hash_columns and not url_columns:
                    continue
                sqlite_media_tables_scanned += 1
                for column in hash_columns:
                    quoted_column = '"' + column.replace('"', '""') + '"'
                    for (value,) in db.execute(
                            f"SELECT DISTINCT {quoted_column} FROM {quoted_table} "
                            f"WHERE {quoted_column} IS NOT NULL"):
                        if value in vod_url_hashes:
                            sqlite_url_hash_matches.add(value)
                for column in url_columns:
                    quoted_column = '"' + column.replace('"', '""') + '"'
                    for (value,) in db.execute(
                            f"SELECT DISTINCT {quoted_column} FROM {quoted_table} "
                            f"WHERE {quoted_column} IS NOT NULL"):
                        if value in by_url:
                            sqlite_exact_url_matches.add(value)

    for item in items:
        item["provenance"]["historical_matches"] = candidate_links.get(item["appearance_id"], [])
    return {
        "historical_m3u_records_scanned": historical_m3u_records,
        "historical_json_files_scanned": historical_json_count,
        "historical_json_objects_scanned": historical_json_objects,
        "historical_sqlite_files_scanned": historical_sqlite_files,
        "historical_sqlite_media_tables_scanned": sqlite_media_tables_scanned,
        "historical_sources_marked_vod": historical_vod_sources,
        "historical_sqlite_exact_url_matches": len(sqlite_exact_url_matches),
        "historical_sqlite_exact_url_hash_matches": len(sqlite_url_hash_matches),
        "historical_alternative_fields_seen_not_assumed_vod": historical_alternative_fields,
        "historical_exact_vod_url_matches": exact_url_matches,
        "historical_exact_title_vod_candidates": exact_title_vod_candidates,
        "historical_inventory_exact_url_matches": inventory_history_matches,
        "previous_http_result_exact_url_matches": old_check_matches,
        "non_vod_historical_name_matches_excluded": non_vod_title_matches,
        "verified_alternative_url_candidates": sum(
            not candidate["same_exact_url"]
            for matches in candidate_links.values() for candidate in matches
        ),
    }


def _series_id(item):
    name = item.get("series_name")
    if not name:
        return None
    key = "\0".join((
        item["provenance"]["source_id"],
        item["provenance"]["source_sha256"],
        _norm(name),
    ))
    return "series:" + digest(key.encode())


def _build_relationships(items):
    series = {}
    seasons = {}
    for item in items:
        series_id = _series_id(item)
        item["series_id"] = series_id
        if series_id:
            node = series.setdefault(series_id, {
                "id": series_id,
                "type": "SERIES",
                "name": item["series_name"],
                "source_id": item["provenance"]["source_id"],
                "source_sha256": item["provenance"]["source_sha256"],
                "appearance_ids": [],
                "episode_ids": [],
                "season_ids": [],
                "identity_basis": "exact_series_name_within_exact_source_revision",
                "metadata": {"year": None, "language": None, "country": None,
                             "genres": [], "synopsis": None, "poster_url": None,
                             "external_ids": {}},
            })
            node["appearance_ids"].append(item["appearance_id"])
            if item["type"] == "EPISODE":
                node["episode_ids"].append(item["appearance_id"])

        season_number = item.get("season_number")
        if season_number is None or item["type"] not in ("EPISODE", "SEASON"):
            continue
        if series_id:
            identity = (series_id, int(season_number))
            season_id = "season:" + digest(
                f"{series_id}\0{season_number}".encode())
        else:
            identity = (item["appearance_id"], int(season_number))
            season_id = "season:" + digest(
                f"{item['appearance_id']}\0{season_number}".encode())
        node = seasons.setdefault(season_id, {
            "id": season_id,
            "type": "SEASON",
            "series_id": series_id,
            "series_name": item.get("series_name"),
            "season_number": int(season_number),
            "episode_ids": [],
            "source_appearance_ids": [],
            "source_records": [],
            "identity_basis": "exact_series_identity_and_explicit_season_number",
        })
        item["season_id"] = season_id
        if item["type"] == "EPISODE":
            node["episode_ids"].append(item["appearance_id"])
        else:
            node["source_appearance_ids"].append(item["appearance_id"])
            node["source_records"].append({
                "appearance_id": item["appearance_id"],
                "title": item["title"],
                "url": item["url"],
                "source_id": item["provenance"]["source_id"],
                "source_sha256": item["provenance"]["source_sha256"],
                "line_number": item["provenance"]["line_number"],
            })
        if series_id and season_id not in series[series_id]["season_ids"]:
            series[series_id]["season_ids"].append(season_id)

    for node in series.values():
        for field in ("appearance_ids", "episode_ids", "season_ids"):
            node[field] = sorted(set(node[field]))
    for node in seasons.values():
        for field in ("episode_ids", "source_appearance_ids"):
            node[field] = sorted(set(node[field]))
        node["source_records"].sort(key=lambda row: row["appearance_id"])
    return sorted(series.values(), key=lambda row: (row["name"].casefold(), row["id"])), \
        sorted(seasons.values(), key=lambda row: (
            (row.get("series_name") or "").casefold(), row["season_number"], row["id"]))


def _url_safety_result(url, result=None):
    if not safe_network_url(url):
        reasons = safety_reasons(url)
        return {
            "attempted": False,
            "state": "NOT_CHECKED_SAFETY",
            "http_status": None,
            "dns_state": "not_attempted",
            "error": None,
            "protection_reasons": reasons,
            "redirects": [],
            "playback_confirmed": False,
        }
    if result is None:
        return {
            "attempted": False,
            "state": "NOT_CHECKED",
            "http_status": None,
            "dns_state": "not_checked",
            "error": None,
            "protection_reasons": [],
            "redirects": [],
            "playback_confirmed": False,
        }

    reason = result.get("reason")
    status = result.get("http_status")
    if reason == "gaierror":
        state, dns_state = "DNS_ERROR", "error"
    elif reason == "non_public_destination":
        state, dns_state = "NOT_CHECKED_NON_PUBLIC_DESTINATION", "blocked"
    elif reason in ("TimeoutError", "bounded_worker_timeout"):
        state, dns_state = "TIMEOUT", "resolved_or_unknown"
    elif reason:
        state, dns_state = "NETWORK_ERROR", "resolved_or_unknown"
    elif status == 200:
        state, dns_state = "HTTP_200", "resolved"
    elif status == 206:
        state, dns_state = "HTTP_206", "resolved"
    elif status is not None:
        state, dns_state = "HTTP_ERROR", "resolved"
    else:
        state, dns_state = "NO_RESPONSE", "unknown"
    return {
        "attempted": bool(result.get("attempted")),
        "state": state,
        "http_status": status,
        "dns_state": dns_state,
        "error": reason,
        "retry_count": result.get("retry_count", 0),
        "redirects": result.get("redirects") or [],
        "playback_confirmed": False,
    }


def _isolated_safe_check(url):
    host = (urlsplit(url).hostname or "").casefold()
    with HOST_LIMIT_LOCK:
        now = time.monotonic()
        scheduled = max(now, HOST_NEXT_REQUEST.get(host, now))
        HOST_NEXT_REQUEST[host] = scheduled + CHECK_RATE_SECONDS
    if scheduled > now:
        time.sleep(scheduled - now)
    command = [sys.executable, str(Path(__file__).resolve()), "--check-one-url", url]
    try:
        completed = subprocess.run(
            command, capture_output=True, text=True, encoding="utf-8",
            timeout=CHECK_TIMEOUT_SECONDS, check=True,
        )
    except subprocess.TimeoutExpired:
        return {
            "attempted": True,
            "http_status": None,
            "redirects": [],
            "reason": "bounded_worker_timeout",
            "retry_count": 0,
        }
    return json.loads(completed.stdout)


def _check_safe_urls(url_entries, input_hash, check_network):
    checkpoint_path = OUTPUT / CHECKPOINT_NAME
    safe_urls = sorted(url for url in url_entries if safe_network_url(url))
    expected_hashes = sorted(digest(url.encode()) for url in safe_urls)
    if checkpoint_path.exists():
        if checkpoint_path.is_symlink():
            raise ValueError("El checkpoint de URL no puede ser un enlace simbólico")
        checkpoint = json.loads(checkpoint_path.read_text(encoding="utf-8"))
        if (checkpoint.get("input_sha256") != input_hash
                or checkpoint.get("safe_url_sha256s") != expected_hashes):
            raise ValueError("El checkpoint VOD pertenece a otra entrada")
    else:
        checkpoint = {
            "input_sha256": input_hash,
            "safe_url_sha256s": expected_hashes,
            "results": {},
        }
        _write_json(checkpoint_path, checkpoint)

    if check_network:
        pending = [url for url in safe_urls if digest(url.encode()) not in checkpoint["results"]]
        with ThreadPoolExecutor(max_workers=4) as executor:
            futures = {executor.submit(_isolated_safe_check, url): digest(url.encode())
                       for url in pending}
            for future in as_completed(futures):
                url_hash = futures[future]
                checkpoint["results"][url_hash] = future.result()
                _write_json(checkpoint_path, checkpoint, replace=True)
    return checkpoint["results"], checkpoint_path


def _url_results(items, saved_checks):
    grouped = defaultdict(list)
    for item in items:
        grouped[item["url"]].append(item)
    result = []
    for url, appearances in sorted(grouped.items(), key=lambda pair: digest(pair[0].encode())):
        url_hash = digest(url.encode())
        saved = saved_checks.get(url_hash)
        state = _url_safety_result(url, saved)
        value = {
            "url_sha256": url_hash,
            "url_redacted": _mask_url(url),
            "appearance_ids": sorted(row["appearance_id"] for row in appearances),
            "appearance_count": len(appearances),
            "source_ids": sorted({row["provenance"]["source_id"] for row in appearances}),
            "type_candidates": sorted({row["type"] for row in appearances}),
            **state,
        }
        result.append(value)
        for item in appearances:
            item["url_check"] = {
                key: value[key] for key in (
                    "url_sha256", "attempted", "state", "http_status", "dns_state",
                    "error", "protection_reasons", "playback_confirmed"
                ) if key in value
            }
    return result


def _title_duplicate_candidates(items):
    by_key = defaultdict(list)
    for item in items:
        if not item["title"] or item["type"] == "UNKNOWN":
            continue
        key = (
            item["type"],
            item.get("series_id"),
            item.get("season_number"),
            item.get("episode_number"),
            _norm(item["title"]),
        )
        by_key[key].append(item)
    return [
        rows for rows in by_key.values()
        if len({row["url"] for row in rows}) > 1
    ]


def _build_issues(items, url_results, title_duplicates):
    issues = []
    for item in items:
        if item["type"] == "UNKNOWN":
            issues.append({
                "issue_type": "unclassified_or_excluded_from_vod",
                "severity": "review",
                "appearance_ids": [item["appearance_id"]],
                "url_sha256": item["url_sha256"],
                "content_type": item["type"],
                "title": item["title"],
                "reason": item["original_classification"]["reason"],
                "evidence": _json_text(item["original_classification"]["evidence"]),
            })
        if not item["title"]:
            issues.append({
                "issue_type": "missing_title",
                "severity": "review",
                "appearance_ids": [item["appearance_id"]],
                "url_sha256": item["url_sha256"],
                "content_type": item["type"],
                "title": "",
                "reason": "Original VOD appearance has no usable title; preserved unchanged.",
                "evidence": _json_text([item["provenance"]["source_file"],
                                        item["provenance"]["line_number"]]),
            })
        if not valid_url(item["url"]):
            issues.append({
                "issue_type": "invalid_url_structure",
                "severity": "review",
                "appearance_ids": [item["appearance_id"]],
                "url_sha256": item["url_sha256"],
                "content_type": item["type"],
                "title": item["title"],
                "reason": "URL failed local syntax validation.",
                "evidence": _json_text([]),
            })

    url_groups = defaultdict(list)
    for item in items:
        url_groups[item["url_sha256"]].append(item)
    for url_hash, rows in url_groups.items():
        if len(rows) < 2:
            continue
        types = sorted({row["type"] for row in rows})
        issues.append({
            "issue_type": "exact_url_shared_by_appearances",
            "severity": "review" if len(types) == 1 else "high",
            "appearance_ids": _json_text(sorted(row["appearance_id"] for row in rows)),
            "url_sha256": url_hash,
            "content_type": _json_text(types),
            "title": _json_text(sorted({row["title"] or "" for row in rows})),
            "reason": "URL repetition retained; no records were merged or removed.",
            "evidence": _json_text(sorted({row["provenance"]["source_id"] for row in rows})),
        })

    for rows in title_duplicates:
        issues.append({
            "issue_type": "same_title_different_url_candidate",
            "severity": "review",
            "appearance_ids": _json_text(sorted(row["appearance_id"] for row in rows)),
            "url_sha256": _json_text(sorted({row["url_sha256"] for row in rows})),
            "content_type": rows[0]["type"],
            "title": rows[0]["title"],
            "reason": "Exact title key has distinct URLs; candidate only, not merged.",
            "evidence": _json_text([row["provenance"]["source_id"] for row in rows]),
        })

    for result in url_results:
        if result["state"] in ("HTTP_ERROR", "TIMEOUT", "DNS_ERROR",
                               "NETWORK_ERROR", "NO_RESPONSE",
                               "NOT_CHECKED_NON_PUBLIC_DESTINATION"):
            issues.append({
                "issue_type": "url_check_result",
                "severity": "review",
                "appearance_ids": _json_text(result["appearance_ids"]),
                "url_sha256": result["url_sha256"],
                "content_type": _json_text(result["type_candidates"]),
                "title": "",
                "reason": f"{result['state']}: {result.get('error') or result.get('http_status')}",
                "evidence": _json_text(result.get("redirects", [])),
            })
    return issues


def _pending_rows(items):
    rows = []
    for item in items:
        reasons = ["playback_not_confirmed"]
        check = item["url_check"]
        if not check["attempted"]:
            reasons.append(check["state"].casefold())
        elif check.get("http_status") == 206:
            reasons.append("partial_http_response")
        elif check.get("http_status") != 200:
            reasons.append("http_response_not_200")
        if item["type"] == "UNKNOWN":
            reasons.append(item["original_classification"]["reason"])
        if item["metadata"]["missing_fields"]:
            reasons.append("metadata_incomplete")
        if item["type"] == "EPISODE" and item["season_number"] is None:
            reasons.append("season_number_not_available")
        rows.append({
            "appearance_id": item["appearance_id"],
            "content_type": item["type"],
            "original_kind": item["original_kind"],
            "title": item["title"],
            "series_name": item["series_name"],
            "season_number": item["season_number"],
            "episode_number": item["episode_number"],
            "url_sha256": item["url_sha256"],
            "url_check_state": check["state"],
            "http_status": check.get("http_status"),
            "attempted": check["attempted"],
            "pending_reasons": _json_text(sorted(set(reasons))),
            "metadata_missing": _json_text(item["metadata"]["missing_fields"]),
            "source_id": item["provenance"]["source_id"],
            "source_sha256": item["provenance"]["source_sha256"],
            "ordinal": item["provenance"]["ordinal"],
            "line_number": item["provenance"]["line_number"],
        })
    return rows


def _inventory_rows(items, url_duplicate_counts):
    rows = []
    for item in items:
        rows.append({
            "appearance_id": item["appearance_id"],
            "content_type": item["type"],
            "original_kind": item["original_kind"],
            "classification_reason": item["original_classification"]["reason"],
            "classification_evidence": _json_text(item["original_classification"]["evidence"]),
            "classification_confidence": item["original_classification"]["confidence"],
            "additional_record": item["additional_record"],
            "title": item["title"],
            "year": item["year"],
            "series_id": item["series_id"],
            "series_name": item["series_name"],
            "season_id": item["season_id"],
            "season_number": item["season_number"],
            "episode_number": item["episode_number"],
            "episode_label": item["episode_label"],
            "episode_title": item["episode_title"],
            "url": item["url"],
            "url_sha256": item["url_sha256"],
            "exact_url_appearance_count": url_duplicate_counts[item["url_sha256"]],
            "logo": item["metadata"]["poster_url"],
            "identifier": item["original"]["identifier"],
            "language": item["metadata"]["language"],
            "country": item["metadata"]["country"],
            "genres": _json_text(item["metadata"]["genres"]),
            "metadata_json": _json_text(item["metadata"]),
            "url_check_state": item["url_check"]["state"],
            "http_status": item["url_check"].get("http_status"),
            "attempted": item["url_check"]["attempted"],
            "playback_confirmed": False,
            "source_id": item["provenance"]["source_id"],
            "source_sha256": item["provenance"]["source_sha256"],
            "source_file": item["provenance"]["source_file"],
            "ordinal": item["provenance"]["ordinal"],
            "line_number": item["provenance"]["line_number"],
            "original_group_id": item["provenance"]["original_group_id"],
            "original_appearance_id": item["provenance"]["original_appearance_id"],
        })
    return rows


def _snapshot_hashes():
    return {
        name: hashlib.sha256((FINAL / name).read_bytes()).hexdigest()
        for name in NON_VOD_FILES
    }


def _verify_preservation(vod_input_hashes, non_vod_hashes):
    for name, expected in vod_input_hashes.items():
        if hashlib.sha256((FINAL / name).read_bytes()).hexdigest() != expected:
            raise ValueError(f"Se modificó una exportación VOD original: {name}")
    for name, expected in non_vod_hashes.items():
        if hashlib.sha256((FINAL / name).read_bytes()).hexdigest() != expected:
            raise ValueError(f"Se modificó fuera del alcance VOD: {name}")


def organize(check_network=False):
    input_names = ("VOD.json", "VOD.m3u", "VOD_FINAL.json", "INVENTARIO_FINAL.csv",
                   "PENDIENTES_FINAL.csv", "CUARENTENA_FINAL.csv", "INCIDENCIAS_FINAL.csv",
                   "COMPROBACIONES_APLAZADAS_FINAL.csv",
                   "APARICIONES_HISTORICAS_RECONCILIADAS.csv",
                   "CUARENTENA_HTTP_RESULTADOS.json")
    input_hashes = {
        name: hashlib.sha256((FINAL / name).read_bytes()).hexdigest()
        for name in input_names
    }
    non_vod_hashes = _snapshot_hashes()
    items, original_data, source_paths = _read_vod_inputs()
    source_revision_count = len(source_paths)
    input_fingerprint = digest(_json_text({
        "input_hashes": input_hashes,
        "source_paths": [
            {"source_id": key[0], "source_sha256": key[1], "path": value}
            for key, value in sorted(source_paths.items())
        ],
        "appearance_ids": sorted(item["appearance_id"] for item in items),
    }).encode())

    historical_summary = _historical_review(items)
    series, seasons = _build_relationships(items)

    url_entries = defaultdict(list)
    for item in items:
        url_entries[item["url"]].append(item)
    saved_checks, checkpoint_path = _check_safe_urls(
        url_entries, input_fingerprint, check_network)
    url_results = _url_results(items, saved_checks)

    url_duplicate_counts = Counter(item["url_sha256"] for item in items)
    title_duplicates = _title_duplicate_candidates(items)
    issues = _build_issues(items, url_results, title_duplicates)
    inventory_rows = _inventory_rows(items, url_duplicate_counts)
    pending_rows = _pending_rows(items)

    type_counts = Counter(item["type"] for item in items)
    original_kind_counts = Counter(item["original_kind"] for item in items)
    additional_counts = Counter(item["type"] for item in items if item["additional_record"])
    safe_urls = sum(safe_network_url(url) for url in url_entries)
    reason_counts = Counter(
        reason for url in url_entries if not safe_network_url(url)
        for reason in safety_reasons(url)
    )
    primary_reason_counts = Counter(
        safety_reasons(url)[0] for url in url_entries if not safe_network_url(url)
    )
    http_counts = Counter(result["state"] for result in url_results)
    duplicate_groups = [group for group in url_entries.values() if len(group) > 1]
    distinct_title_candidates = len(title_duplicates)
    appearance_urls = {row["url"] for row in original_data}
    if len(items) != len(original_data) or {item["url"] for item in items} != appearance_urls:
        raise ValueError("El catálogo final no reconcilia con las apariciones originales")
    if sum(type_counts.values()) != 8268:
        raise ValueError("Las clasificaciones VOD no concilian con el inventario original")

    for name in REQUIRED_OUTPUTS:
        path = OUTPUT / name
        if path.exists() or path.is_symlink():
            raise ValueError(f"No se sobrescribe una salida previa: {name}")

    source_additional_counts = {
        key: value for key, value in sorted(additional_counts.items())
    }
    summary = {
        "scope": "VOD only",
        "input_appearance_count": len(original_data),
        "input_unique_url_count": len(url_entries),
        "input_repeated_url_appearance_count": len(original_data) - len(url_entries),
        "exact_duplicate_url_groups": len(duplicate_groups),
        "original_kind_counts": dict(sorted(original_kind_counts.items())),
        "classified_appearance_counts": dict(sorted(type_counts.items())),
        "series_entity_count": len(series),
        "season_entity_count": len(seasons),
        "episode_count_with_series_relation": sum(bool(item["series_id"]) for item in items
                                                  if item["type"] == "EPISODE"),
        "episode_count_with_season_relation": sum(bool(item["season_id"]) for item in items
                                                  if item["type"] == "EPISODE"),
        "additional_records_processed": sum(item["additional_record"] for item in items),
        "additional_records_by_final_type": source_additional_counts,
        "unclassified_appearance_count": type_counts["UNKNOWN"],
        "metadata": {
            "original_logo_values": sum(bool(item["metadata"]["poster_url"]) for item in items),
            "explicit_title_years": sum(item["year"] is not None for item in items),
            "language_values": sum(bool(item["metadata"]["language"]) for item in items),
            "country_values": sum(bool(item["metadata"]["country"]) for item in items),
            "genre_values": sum(bool(item["metadata"]["genres"]) for item in items),
            "description_values": sum(bool(item["metadata"]["synopsis"]) for item in items),
            "duration_values": sum(item["metadata"]["duration_seconds"] is not None for item in items),
            "external_id_records": sum(bool(item["metadata"]["external_ids"]) for item in items),
        },
        "duplicate_review": {
            "exact_url_groups": len(duplicate_groups),
            "extra_appearances_in_repeated_url_groups": sum(len(group) - 1 for group in duplicate_groups),
            "same_title_different_url_candidate_groups": distinct_title_candidates,
            "contents_merged": 0,
            "appearances_removed": 0,
        },
        "historical_review": historical_summary,
        "url_validation": {
            "unique_urls": len(url_entries),
            "syntactically_valid_urls": sum(valid_url(url) for url in url_entries),
            "safe_by_existing_network_guard": safe_urls,
            "not_attempted_by_existing_safety_guard": len(url_entries) - safe_urls,
            "overlapping_safety_reasons": dict(sorted(reason_counts.items())),
            "exclusive_primary_safety_reason": dict(sorted(primary_reason_counts.items())),
            "checked_unique_urls": sum(result["attempted"] for result in url_results),
            "results_by_state": dict(sorted(http_counts.items())),
            "playback_confirmed": 0,
            "stream_checks_from_previous_saved_results": historical_summary[
                "previous_http_result_exact_url_matches"],
            "source_playlist_fetch_http_200_is_not_stream_validation": True,
        },
        "pending_appearance_rows": len(pending_rows),
        "issues_rows": len(issues),
        "all_original_appearances_preserved": len(items) == 8268,
        "original_vod_files_preserved": True,
        "non_vod_exports_unchanged": True,
        "source_revision_count": source_revision_count,
        "source_line_reconciliation_count": len(items),
        "input_sha256": input_hashes,
        "non_vod_export_sha256": non_vod_hashes,
        "checkpoint_path": str(checkpoint_path),
        "outputs": {name: str(OUTPUT / name) for name in REQUIRED_OUTPUTS},
        "backup_directory": str(BACKUP),
        "playback_confirmed": False,
    }

    catalog = {
        "schema_version": 1,
        "scope": "VOD",
        "classification_policy": {
            "content_types": ["MOVIE", "SERIES", "SEASON", "EPISODE", "UNKNOWN"],
            "series_identity": "exact series name within one exact source revision",
            "season_identity": "series identity and explicit season number",
            "same_url_policy": "preserve all appearances; report exact URL sharing without merging",
            "unknown_policy": "retain all records and explain insufficient or linear evidence",
            "playback_policy": "HTTP status is reachability evidence only, never playback confirmation",
        },
        "summary": summary,
        "movies": [item for item in items if item["type"] == "MOVIE"],
        "series": series,
        "seasons": seasons,
        "episodes": [item for item in items if item["type"] == "EPISODE"],
        "unknown": [item for item in items if item["type"] == "UNKNOWN"],
        "all_appearances": items,
        "url_results": url_results,
        "incidents": issues,
    }

    columns = list(inventory_rows[0])
    pending_columns = list(pending_rows[0])
    issue_columns = (
        "issue_type", "severity", "appearance_ids", "url_sha256", "content_type",
        "title", "reason", "evidence",
    )
    _write_json(OUTPUT / "VOD_PELICULAS.json", catalog["movies"])
    _write_json(OUTPUT / "VOD_SERIES.json", series)
    _write_json(OUTPUT / "VOD_TEMPORADAS.json", seasons)
    _write_json(OUTPUT / "VOD_EPISODIOS.json", catalog["episodes"])
    _write_json(OUTPUT / "VOD_CATALOGO_COMPLETO.json", catalog)
    _write_csv(OUTPUT / "VOD_INVENTARIO.csv", columns, inventory_rows)
    _write_csv(OUTPUT / "VOD_PENDIENTES.csv", pending_columns, pending_rows)
    _write_csv(OUTPUT / "VOD_INCIDENCIAS.csv", issue_columns, issues)
    _write_json(OUTPUT / "VOD_URL_RESULTADOS.json", url_results)
    _write_json(OUTPUT / "VOD_RECUPERACION_RESUMEN.json", summary)

    manifest_paths = [OUTPUT / name for name in REQUIRED_OUTPUTS[:-1]]
    manifest_text = "".join(
        f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.name}\n"
        for path in manifest_paths
    )
    with (OUTPUT / "VOD_SHA256SUMS.txt").open("x", encoding="utf-8", newline="\n") as file:
        file.write(manifest_text)
    os.chmod(OUTPUT / "VOD_SHA256SUMS.txt", 0o644)
    _verify_preservation(input_hashes, non_vod_hashes)
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check-one-url", help=argparse.SUPPRESS)
    parser.add_argument(
        "--check-safe-urls", action="store_true",
        help="Check only URLs allowed by the existing guard, with safe redirects and bounded reads",
    )
    args = parser.parse_args()
    if args.check_one_url:
        if not safe_network_url(args.check_one_url):
            raise ValueError("La URL no está autorizada por las protecciones existentes")
        print(json.dumps(bounded_http_check(args.check_one_url), ensure_ascii=False))
        return
    print(json.dumps(organize(check_network=args.check_safe_urls),
                     ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
