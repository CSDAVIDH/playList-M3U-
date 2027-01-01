#!/usr/bin/env python3
"""Lee la configuración local de fuentes sin descargar listas."""

import argparse
import json
import os
from pathlib import Path
import re
import shlex
import sys
from urllib.parse import urlsplit


SOURCE_VARIABLES = {
    "original": "SOURCE_ORIGINAL",
    "international": "SOURCE_IPTV_ORG_INTERNATIONAL",
    "spain": "SOURCE_IPTV_ORG_SPAIN",
    "brazil": "SOURCE_FREE_TV_BRAZIL",
    "manual": "SOURCE_MANUAL",
    "telechancho": "SOURCE_TELECHANCHO",
    "m3ucl-ar": "SOURCE_M3UCL_AR",
    "m3ucl-bo": "SOURCE_M3UCL_BO",
    "m3ucl-br": "SOURCE_M3UCL_BR",
    "m3ucl-cl": "SOURCE_M3UCL_CL",
    "m3ucl-co": "SOURCE_M3UCL_CO",
    "m3ucl-ec": "SOURCE_M3UCL_EC",
    "m3ucl-es": "SOURCE_M3UCL_ES",
    "m3ucl-mx": "SOURCE_M3UCL_MX",
    "m3ucl-py": "SOURCE_M3UCL_PY",
    "m3ucl-pe": "SOURCE_M3UCL_PE",
    "m3ucl-do": "SOURCE_M3UCL_DO",
    "m3ucl-ve": "SOURCE_M3UCL_VE",
    "m3ucl-music": "SOURCE_M3UCL_MUSIC",
    "m3ucl-religion": "SOURCE_M3UCL_RELIGION",
    "m3ucl-total": "SOURCE_M3UCL_TOTAL",
    "iptvorg-spa": "SOURCE_IPTV_ORG_SPANISH",
    "tdt-tv": "SOURCE_TDT_TV",
    "tdt-tv-mpd": "SOURCE_TDT_TV_MPD",
    "tdt-radio": "SOURCE_TDT_RADIO",
    "tdt-tvradio": "SOURCE_TDT_TVRADIO",
    "tdt-tvradio-mpd": "SOURCE_TDT_TVRADIO_MPD",
    "cinema": "SOURCE_CINEMA",
    "raiseryt": "SOURCE_RAISERYT",
    "dibujos": "SOURCE_DIBUJOS",
    "ghibli": "SOURCE_GHIBLI",
    "mario": "SOURCE_MARIO",
    "animal-crossing": "SOURCE_ANIMAL_CROSSING",
    "jefe": "SOURCE_JEFE",
    "free-codecs": "SOURCE_FREE_CODECS",
    "passion-wii": "SOURCE_PASSION_WII",
    "passion-kids": "SOURCE_PASSION_KIDS",
}
AUDIT_VARIABLES = {
    "provided-chile": "AUDIT_IPTV_CHILE_URL",
    "provided-iptvorg-home": "AUDIT_IPTV_ORG_DIRECTORY_URL",
    "provided-latam": "AUDIT_M3UCL_LATAM_URL",
}
PATH_VARIABLES = (
    "TV_M3U_PATH", "RADIO_M3U_PATH", "SOURCE_ORIGINAL_LOCAL_PATH",
    "SOURCE_ORIGINAL_BACKUP_PATH",
)
DEFAULT_ENV = Path(__file__).resolve().parents[1] / ".env"


def read_env(path):
    values = {}
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        key, separator, raw = line.partition("=")
        if not separator or not re.fullmatch(r"[A-Z][A-Z0-9_]*", key) or key in values:
            raise ValueError(f"Asignación inválida o duplicada en la línea {number}")
        try:
            parts = shlex.split(raw, comments=False)
        except ValueError as error:
            raise ValueError(f"Valor inválido en la línea {number}") from error
        if len(parts) > 1:
            raise ValueError(f"Valor sin comillas en la línea {number}")
        values[key] = parts[0] if parts else ""
    return values


def load_config(path=DEFAULT_ENV, environ=None):
    values = read_env(Path(path))
    environment = os.environ if environ is None else environ
    expected = set(PATH_VARIABLES) | set(AUDIT_VARIABLES.values())
    for prefix in SOURCE_VARIABLES.values():
        expected.update((prefix + "_URL", prefix + "_ENABLED"))
    for key in expected:
        if key in environment:
            values[key] = environment[key]
        if key not in values:
            raise ValueError(f"Falta la variable {key}")

    def checked_url(key):
        value = values[key]
        if value:
            try:
                parsed = urlsplit(value)
                if (parsed.scheme not in ("http", "https") or not parsed.hostname
                        or parsed.port is not None and not 0 < parsed.port < 65536
                        or re.search(r"\s|[\x00-\x1f\x7f]", value)):
                    raise ValueError
            except ValueError as error:
                raise ValueError(f"URL inválida en {key}") from error
        return value

    sources = {}
    for source_id, prefix in SOURCE_VARIABLES.items():
        key = prefix + "_ENABLED"
        if values[key] not in ("true", "false"):
            raise ValueError(f"{key} debe ser true o false")
        sources[source_id] = {
            "url": checked_url(prefix + "_URL"),
            "enabled": values[key] == "true",
        }
    return {
        "sources": sources,
        "audit": {source_id: checked_url(key) for source_id, key in AUDIT_VARIABLES.items()},
        "paths": {key: values[key] for key in PATH_VARIABLES},
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", type=Path, default=DEFAULT_ENV)
    args = parser.parse_args(argv)
    config = load_config(args.env_file)
    report = {
        "sources": {key: {"enabled": value["enabled"], "url_configured": bool(value["url"])}
                    for key, value in config["sources"].items()},
        "audit_urls_configured": {key: bool(value) for key, value in config["audit"].items()},
        "paths_configured": {key: bool(value) for key, value in config["paths"].items()},
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except OSError as error:
        print(f"No se pudo leer la configuración: {type(error).__name__}", file=sys.stderr)
        sys.exit(1)
    except ValueError as error:
        print(f"Configuración inválida: {error}", file=sys.stderr)
        sys.exit(1)
