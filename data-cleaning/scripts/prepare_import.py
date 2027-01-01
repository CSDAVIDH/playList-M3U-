#!/usr/bin/env python3
"""Conciliar las capturas privadas y preparar un índice de entrada sin importar."""

import argparse
from collections import Counter
from contextlib import closing
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys

from fetch_sources import ROOT, playlist_kind, private_directory, write_manifest
from source_config import SOURCE_VARIABLES, AUDIT_VARIABLES, load_config


def digest_file(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verify_file(root, item):
    relative = Path(item["file"])
    if relative.is_absolute() or ".." in relative.parts or relative == Path("."):
        raise ValueError("Ruta de captura inválida")
    path = root / relative
    resolved = path.resolve(strict=True)
    if root not in resolved.parents or path != resolved:
        raise ValueError("La captura no debe contener enlaces simbólicos")
    info = path.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077:
        raise ValueError("Captura no privada o inválida")
    if info.st_size != item["bytes"] or digest_file(path) != item["sha256"]:
        raise ValueError(f"Huella o tamaño incorrecto: {relative}")
    return path


def registry_scopes():
    text = (ROOT / "src/modules/tv/tvSources.ts").read_text(encoding="utf-8")
    pairs = re.findall(r"\{ id: '([^']+)'.*?scope: '(live|vod|special)'", text)
    scopes = dict(pairs)
    if len(scopes) != len(pairs) or set(scopes) != set(SOURCE_VARIABLES):
        raise ValueError("El registro de fuentes cambió; revisar los ámbitos antes de importar")
    return scopes


def structural_check(path, role):
    if role == "sqlite":
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
            results = [row[0] for row in db.execute("PRAGMA quick_check")]
        if results != ["ok"]:
            raise ValueError("Una copia SQLite no pasó quick_check")
        return "sqlite_quick_check_ok"
    if path.suffix.lower() == ".json":
        json.loads(path.read_bytes())
        return "json_valid"
    return "sha256_verified"


def reconcile(output, config, scopes, inventory_path):
    root = private_directory(output)
    manifest_path = root / "manifest.json"
    if manifest_path.is_symlink() or not manifest_path.is_file():
        raise ValueError("No existe un manifiesto de captura válido")
    info = manifest_path.stat()
    if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077:
        raise ValueError("El manifiesto de captura no es privado")
    manifest = json.loads(manifest_path.read_bytes())
    source_ids = set(config["sources"]) | set(config["audit"])
    if set(manifest["sources"]) != source_ids:
        raise ValueError("El manifiesto no coincide con las fuentes configuradas")
    for source in source_ids:
        url = (config["sources"][source]["url"] if source in config["sources"]
               else config["audit"][source])
        expected = hashlib.sha256(url.encode()).hexdigest() if url else None
        if manifest["sources"][source].get("url_sha256") != expected:
            raise ValueError(f"La configuración cambió desde la captura: {source}")
    if not manifest.get("historical_inventory_sha256"):
        raise ValueError("Falta el inventario histórico para conciliar los respaldos")
    if not manifest.get("historical_copies") or not manifest.get("historical_captures"):
        raise ValueError("Faltan copias o capturas históricas en el manifiesto")
    inventory_path = Path(inventory_path)
    if (inventory_path.is_symlink() or not inventory_path.is_file()
            or inventory_path.stat().st_uid != os.getuid() or stat.S_IMODE(inventory_path.stat().st_mode) & 0o077):
        raise ValueError("El inventario histórico original no es privado")
    if digest_file(inventory_path) != manifest["historical_inventory_sha256"]:
        raise ValueError("La huella del inventario histórico no coincide")
    original_inventory = json.loads(inventory_path.read_bytes())
    if not isinstance(original_inventory, list) or len(original_inventory) != len(manifest["historical_copies"]):
        raise ValueError("Faltan copias con respecto al inventario histórico original")
    if {item["index"] for item in manifest["historical_copies"]} != set(range(1, len(manifest["historical_copies"]) + 1)):
        raise ValueError("La secuencia de copias históricas está incompleta")

    physical = {}
    inputs = {}
    source_inputs = {source: set() for source in source_ids | {"backup-original", "backup-added"}}
    notes = []

    def verified(item, provenance):
        key = item["file"]
        if key in physical:
            if physical[key]["sha256"] != item["sha256"] or physical[key]["bytes"] != item["bytes"]:
                raise ValueError("Referencia de captura contradictoria")
        else:
            path = verify_file(root, item)
            physical[key] = {"file": key, "sha256": item["sha256"], "bytes": item["bytes"],
                             "provenance": [], "path": path}
        physical[key]["provenance"].append(provenance)
        return physical[key]["path"]

    def add_input(source, scope, kind, item, provenance):
        path = verified(item, provenance)
        if playlist_kind(path.read_bytes()) != kind:
            raise ValueError(f"Formato de lista inesperado: {item['file']}")
        key = (source, item["sha256"])
        if key not in inputs:
            inputs[key] = {"source_id": source, "scope": scope, "format": kind,
                           "sha256": item["sha256"], "bytes": item["bytes"],
                           "files": [], "provenance": []}
        entry = inputs[key]
        if entry["format"] != kind:
            raise ValueError("Formato contradictorio para la misma fuente y huella")
        if item["file"] not in entry["files"]:
            entry["files"].append(item["file"])
        entry["provenance"].append(provenance)
        source_inputs.setdefault(source, set()).add(item["sha256"])

    for source, item in manifest["sources"].items():
        if item.get("file"):
            provenance = {"kind": "remote", "source_id": source, "status": item["status"],
                          "checked_at": item.get("checked_at")}
            if item["status"] == "downloaded" and item.get("kind") in ("m3u_playlist", "raiser_playlist"):
                add_input(source, scopes.get(source, "provided"), item["kind"], item, provenance)
            else:
                verified(item, provenance)
                notes.append({"file": item["file"], "reason": item["status"], "source_id": source})

    for source, attempts in manifest.get("source_attempts", {}).items():
        for index, item in enumerate(attempts):
            if item.get("file"):
                verified(item, {"kind": "prior_attempt", "source_id": source, "index": index})

    local_ids = {"SOURCE_ORIGINAL_LOCAL_PATH": "backup-original",
                 "SOURCE_ORIGINAL_BACKUP_PATH": "backup-added"}
    if set(manifest["local"]) != set(local_ids):
        raise ValueError("Faltan las dos copias locales originales")
    for key, source in local_ids.items():
        item = manifest["local"][key]
        if item.get("status") != "copied" or item.get("kind") != "m3u_playlist":
            raise ValueError(f"Copia local no disponible: {key}")
        current = Path(config["paths"][key])
        if not current.is_absolute():
            current = ROOT / current
        if not current.is_file() or digest_file(current) != item["sha256"]:
            raise ValueError(f"La copia local ya no coincide con su original: {key}")
        add_input(source, "backup", "m3u_playlist", item, {"kind": "local", "variable": key})

    history = []
    actual_snapshots = Counter()
    for item in manifest["historical_copies"]:
        original = original_inventory[item["index"] - 1]
        if (item["sha256"] != original["sha256"] or item["bytes"] != original["size"]
                or item["role"] != original["role"] or item["original_path"] != original["path"]):
            raise ValueError("Una copia no corresponde al inventario histórico original")
        provenance = {"kind": "historical_copy", "index": item["index"],
                      "role": item["role"], "original_path": item["original_path"]}
        path = verified(item, provenance)
        history.append({**item, "validation": structural_check(path, item["role"])})
        if item["role"] == "sqlite":
            with closing(sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
                tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                if {"snapshots", "snapshot_attempts", "sources"}.issubset(tables):
                    for table in ("snapshots", "snapshot_attempts"):
                        for source, checked, outcome, expected, body in db.execute(
                                f"SELECT source_id,checked_at,outcome,content_hash,body FROM {table} WHERE body IS NOT NULL"):
                            body = bytes(body)
                            actual_snapshots[(item["index"], table, source, checked, outcome, expected,
                                              hashlib.sha256(body).hexdigest(), len(body), playlist_kind(body))] += 1

    copies_by_index = {item["index"]: item for item in manifest["historical_copies"]}
    recorded_snapshots = Counter()
    for index, item in enumerate(manifest["historical_captures"]):
        if item["copy_index"] not in copies_by_index or copies_by_index[item["copy_index"]]["role"] != "sqlite":
            raise ValueError("Una captura histórica no tiene una copia SQLite de origen")
        if not item["hash_valid"] or item["sha256"] != item["expected_sha256"]:
            raise ValueError("Una captura histórica no coincide con su huella original")
        recorded_snapshots[(item["copy_index"], item["table"], item["source"], item["checked_at"],
                            item["outcome"], item["expected_sha256"], item["sha256"],
                            item["bytes"], item["kind"])] += 1
        source = item["source"]
        provenance = {"kind": "historical_capture", "record": index, "source_id": source,
                      "copy_index": item["copy_index"], "table": item["table"],
                      "checked_at": item["checked_at"], "outcome": item["outcome"]}
        if item["kind"] == "m3u_playlist" and item["outcome"] in ("valid", "manual_reference"):
            add_input(source, scopes.get(source, "backup" if source.startswith("backup-") else "provided"),
                      "m3u_playlist", item, provenance)
        else:
            verified(item, provenance)
            notes.append({"file": item["file"], "reason": "historical_" + item["outcome"],
                          "source_id": source})
    if recorded_snapshots != actual_snapshots:
        raise ValueError("Las capturas no concuerdan con las bases históricas originales")

    source_states = {}
    for source, item in manifest["sources"].items():
        if item["status"] == "downloaded":
            disposition = "downloaded"
        elif source_inputs[source]:
            disposition = "historical_capture_available"
        elif source == "provided-iptvorg-home" and source_inputs.get("international"):
            disposition = "directory_documentation"
        else:
            disposition = "unavailable"
        source_states[source] = {
            "capture_status": item["status"], "http_status": item.get("http_status"),
            "source_url": item.get("source_url"), "url_sha256": item.get("url_sha256"),
            "enabled_by_default": item.get("enabled_by_default"), "checked_at": item.get("checked_at"),
            "disposition": disposition, "input_sha256": sorted(source_inputs[source]),
            "action": item.get("action"),
        }
        if disposition == "directory_documentation":
            source_states[source]["documented_main_playlist_source"] = "international"
            source_states[source]["evidence"] = "https://github.com/iptv-org/iptv#playlists"

    archive = []
    for entry in physical.values():
        archive.append({key: value for key, value in entry.items() if key != "path"})
    archive.sort(key=lambda item: item["file"])
    inputs_list = sorted(inputs.values(), key=lambda item: (item["source_id"], item["sha256"]))
    source_manifest_sha256 = digest_file(manifest_path)
    actual_files = {str(path.relative_to(root)) for path in root.rglob("*") if path.is_file()}
    unexpected = sorted(actual_files - set(physical) - {"manifest.json", "import-plan.json"})
    if unexpected:
        raise ValueError("Hay archivos no conciliados en el directorio de capturas")
    return {
        "version": 1, "created_at": datetime.now(timezone.utc).isoformat(),
        "capture_manifest_sha256": source_manifest_sha256,
        "historical_inventory_sha256": manifest["historical_inventory_sha256"],
        "original_historical_inventory": original_inventory,
        "sources": source_states, "playlist_inputs": inputs_list,
        "historical_copies": history, "archived_files": archive,
        "excluded_responses": notes,
        "summary": {
            "configured_sources": len(source_states),
            "source_dispositions": dict(sorted(Counter(item["disposition"] for item in source_states.values()).items())),
            "playlist_source_versions": len(inputs_list),
            "playlist_scopes": dict(sorted(Counter(item["scope"] for item in inputs_list).items())),
            "historical_copy_records": len(history),
            "historical_capture_records": len(manifest["historical_captures"]),
            "physical_files": len(archive),
            "excluded_response_records": len(notes),
        },
        "usage": {
            "playlist_inputs": "Procesar por source_id y sha256 conservando todas las procedencias; no fusionar fuentes distintas.",
            "historical_copies": "Conservar todas; tratar JSON reducidos como referencias y SQLite como archivo estructurado, no como listas.",
            "excluded_responses": "No importar como listas las respuestas fallidas o no válidas.",
            "vod": "Los registros VOD son informativos; no habilitar su reproducción.",
        },
    }


def iter_verified_inputs(output):
    root = private_directory(output)
    plan_path = root / "import-plan.json"
    if plan_path.is_symlink() or not plan_path.is_file():
        raise ValueError("No existe un índice de importación válido")
    info = plan_path.stat()
    if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077:
        raise ValueError("El índice de importación no es privado")
    plan = json.loads(plan_path.read_bytes())
    if digest_file(root / "manifest.json") != plan["capture_manifest_sha256"]:
        raise ValueError("El índice de importación está desactualizado")
    for item in plan["playlist_inputs"]:
        for name in item["files"]:
            path = verify_file(root, {"file": name, "bytes": item["bytes"], "sha256": item["sha256"]})
            data = path.read_bytes()
            if hashlib.sha256(data).hexdigest() != item["sha256"]:
                raise ValueError("La captura cambió durante la lectura")
            yield item, data
            break
        else:
            raise ValueError("Una fuente no tiene archivos de entrada")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--inventory", required=True, type=Path)
    args = parser.parse_args(argv)
    os.umask(0o077)
    root = private_directory(args.output)
    result = reconcile(root, load_config(), registry_scopes(), args.inventory)
    write_manifest(root / "import-plan.json", result)
    if sum(1 for _ in iter_verified_inputs(root)) != len(result["playlist_inputs"]):
        raise ValueError("No se pudieron leer todas las entradas de listas")
    print(json.dumps(result["summary"], ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError, sqlite3.Error) as error:
        print(f"No se pudo conciliar el inventario: {type(error).__name__}: {error}", file=sys.stderr)
        sys.exit(1)
