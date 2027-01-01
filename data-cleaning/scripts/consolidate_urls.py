#!/usr/bin/env python3
"""Consolida por URL los resultados privados de una limpieza anterior."""

import argparse
from collections import Counter, defaultdict
import json
import os
from pathlib import Path
import re
import stat
import sys

from clean import availability, digest, private_root, valid_url, write_json, write_m3u


def comparison_url(url):
    """Only case-fold scheme/ASCII host and remove an exact default port."""
    if not valid_url(url):
        return None, []
    match = re.fullmatch(r"([^:/?#]+)://([^/?#]*)(.*)", url, re.DOTALL)
    if not match:
        return None, []
    scheme, authority, suffix = match.groups()
    userinfo, at, hostport = authority.rpartition("@")
    prefix = userinfo + at if at else ""
    if not at:
        hostport = authority
    if hostport.startswith("["):
        end = hostport.find("]")
        host, port = hostport[:end + 1], hostport[end + 1:]
    else:
        host, separator, number = hostport.rpartition(":")
        if separator:
            port = separator + number
        else:
            host, port = hostport, ""
    steps = []
    canonical_scheme = scheme.lower()
    if canonical_scheme != scheme:
        steps.append("scheme_case")
    canonical_host = host.lower() if host.isascii() and "%" not in host else host
    if canonical_host != host:
        steps.append("host_case")
    if (canonical_scheme, port) in (("http", ":80"), ("https", ":443")):
        port = ""
        steps.append("default_port")
    return canonical_scheme + "://" + prefix + canonical_host + port + suffix, steps


def evidence_type(rows):
    confirmed = {r["type"] for r in rows if r["type"] in ("tv", "radio") and
                 r["classification"] == "confirmed" and r["verification"] == "verified"}
    declared = {r["type"] for r in rows if r["type"] in ("tv", "radio")}
    for row in rows:
        for item in row["evidence"]:
            if item.get("basis") in ("playlist_metadata_or_dedicated_source",
                                      "radio_name_and_endpoint_or_audio_extension",
                                      "verified_video_track", "verified_audio_only_tracks"):
                if item.get("kind") in ("tv", "radio"):
                    declared.add(item["kind"])
            if item.get("basis") == "contradictory_metadata":
                declared.update(("tv", "radio"))
    if len(confirmed) == 1:
        kind = next(iter(confirmed))
        return kind, "confirmed", "high", "verified", len(declared) > 1
    if len(confirmed) > 1 or len(declared) > 1:
        return None, None, "low", "pending", True
    if len(declared) == 1:
        kind = next(iter(declared))
        confidence = "medium" if any(r["type"] == kind and r["confidence"] in ("medium", "high") for r in rows) else "low"
        return kind, "provisional", confidence, "pending", False
    return None, None, "low", "pending", False


def variants(rows, field):
    values = defaultdict(list)
    for row in rows:
        value = row.get(field)
        if value:
            values[str(value)].append(row["trace_id"])
    return [{"value": value, "occurrence_ids": ids} for value, ids in sorted(values.items())]


def resolve_group(key, rows):
    eligible = [r for r in rows if not r["quarantine_reasons"]]
    kind, classification, confidence, verification, type_conflict = evidence_type(eligible)
    rank = {"high": 2, "medium": 1, "low": 0}
    choices = [r for r in eligible if r["type"] == kind] if kind else []
    choices = choices or eligible or rows
    chosen = sorted(choices, key=lambda r: (
        -(r["verification"] == "verified"), -rank.get(r["confidence"], 0),
        -bool(r["name"]), -bool(r["logo"]), r["trace_id"]
    ))[0]
    fields = {field: variants(rows, field) for field in ("name", "logo", "country", "language", "group", "identifier")}
    def unambiguous(field):
        return fields[field][0]["value"] if len(fields[field]) == 1 else None

    checks = {}
    for row in rows:
        if row.get("technical_result"):
            result = row["technical_result"]
            checks[json.dumps(result, sort_keys=True, ensure_ascii=False)] = result
    ordered_checks = sorted(checks.values(), key=lambda item: item["checked_at"])
    latest = ordered_checks[-1] if ordered_checks else None
    details = {
        "id": digest(key.encode()), "comparison_url": key, "url": chosen["url"],
        "original_urls": variants(rows, "url"),
        "url_equivalence": "scheme/ASCII host case and exact default ports only; path, query and fragment preserved",
        "name": unambiguous("name"), "logo": unambiguous("logo"), "country": unambiguous("country"),
        "language": unambiguous("language"), "category": unambiguous("group"),
        "identifier": unambiguous("identifier"),
        "names": [item["value"] for item in fields["name"]],
        "logos": [item["value"] for item in fields["logo"]],
        "source": sorted({r["source"] for r in rows}),
        "presentation": {field: chosen[field] for field in ("name", "logo", "country", "language", "group", "identifier")},
        "presentation_selection": "deterministic display only; conflicting metadata is unresolved",
        "metadata_variants": fields, "type": kind, "classification": classification, "confidence": confidence,
        "verification": verification, "availability": availability(latest), "technical_checks": ordered_checks,
        "classification_evidence": [{"trace_id": r["trace_id"], "type": r["type"],
                                     "evidence": r["evidence"]} for r in eligible],
        "provenance": [{"trace_id": r["trace_id"], "source": r["source"], "origin": r["origin"],
                        "snapshot": r["snapshot"], "ordinal": r["ordinal"],
                        "structural_quarantine": bool(r["quarantine_reasons"])} for r in rows],
        "occurrence_ids": [r["trace_id"] for r in rows],
        "eligible_occurrence_ids": [r["trace_id"] for r in eligible],
        "occurrence_count": len(rows),
        "eligible_occurrence_count": len(eligible),
        "conflicts": [field for field, values in fields.items() if len(values) > 1] + (["type"] if type_conflict else []),
        "quarantine_reason": ("no_structurally_valid_occurrence" if not eligible else
                              "contradictory_type_evidence" if type_conflict and kind is None else
                              "insufficient_type_evidence" if kind is None else None),
        "attributes": chosen["attributes"], "original": chosen["original"],
    }
    return details


def consolidate(rows):
    grouped = defaultdict(list)
    structural = []
    comparisons = []
    for row in rows:
        key, steps = comparison_url(row["url"])
        if row["quarantine_reasons"] or key is None:
            structural.append(row)
        if key is not None:
            grouped[key].append(row)
        comparisons.append({"trace_id": row["trace_id"], "original_url": row["url"],
                            "comparison_url": key, "normalization_steps": steps,
                            "comparison_result": "invalid" if key is None else "normalized" if steps else "exact",
                            "equivalence_justification": ("case/default-port normalization only" if steps else
                                                          "identical spelling" if key is not None else "invalid URL"),
                            "transmission_id": digest(key.encode()) if key is not None else None,
                            "structural_quarantine": bool(row["quarantine_reasons"]) or key is None})
    groups = [resolve_group(key, group) for key, group in sorted(grouped.items())]
    classified = [g for g in groups if g["type"] and g["eligible_occurrence_ids"]]
    review = [g for g in groups if not g["type"] and g["eligible_occurrence_ids"]]
    classified_occurrences = sum(len(g["eligible_occurrence_ids"]) for g in classified)
    absorbed = classified_occurrences - len(classified)
    review_occurrences = sum(len(g["eligible_occurrence_ids"]) for g in review)
    if len(rows) != len(classified) + absorbed + review_occurrences + len(structural):
        raise ValueError("Los destinos no concilian con las apariciones.")
    original_urls = {r["url"] for r in rows if r["url"]}
    exact_urls = Counter(r["url"] for r in rows if valid_url(r["url"]))
    stats = {
        "appearances": len(rows), "distinct_original_urls": len(original_urls),
        "invalid_url_appearances": sum(not valid_url(r["url"]) for r in rows),
        "unrecoverable_url_appearances": sum(not r["url"] for r in rows),
        "distinct_comparison_urls": len(groups),
        "exact_duplicate_url_groups": sum(count > 1 for count in exact_urls.values()),
        "exact_repeated_appearances": sum(count - 1 for count in exact_urls.values()),
        "normalized_equivalence_groups": sum(len(g["original_urls"]) > 1 for g in groups),
        "duplicate_url_groups": sum(len(g["occurrence_ids"]) > 1 for g in groups),
        "all_url_repeated_appearances": sum(len(g["occurrence_ids"]) - 1 for g in groups),
        "clean_transmissions": len(classified), "absorbed_clean_appearances": absorbed,
        "tv_transmissions": sum(g["type"] == "tv" for g in classified),
        "radio_transmissions": sum(g["type"] == "radio" for g in classified),
        "classification_quarantine_groups": len(review),
        "classification_quarantine_appearances": review_occurrences,
        "structural_quarantine_appearances": len(structural),
        "structural_only_url_groups": sum(not g["eligible_occurrence_ids"] for g in groups),
        "type_conflict_groups": sum("type" in g["conflicts"] for g in groups),
        "metadata_conflict_groups": sum(bool(g["conflicts"]) for g in groups),
        "classification_by_clean_transmission": dict(sorted(Counter(
            f'{g["type"]}_{g["classification"]}' for g in classified).items())),
        "availability_by_clean_transmission": dict(sorted(Counter(g["availability"] for g in classified).items())),
    }
    return groups, classified, review, structural, comparisons, stats


def load_private(path):
    if path.is_symlink() or not path.is_file() or path.stat().st_uid != os.getuid() or stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise ValueError(f"Archivo de entrada no privado: {path.name}")
    data = path.read_bytes()
    return json.loads(data), digest(data)


def prepare_directory(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if path.is_symlink() or path.stat().st_uid != os.getuid() or stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise ValueError(f"Directorio no privado: {path}")


def run(previous, output, project):
    previous = private_root(previous, project)
    output = private_root(output, project)
    if output == previous or previous in output.parents or output in previous.parents:
        raise ValueError("La salida debe estar separada de los resultados anteriores.")
    inputs = {}
    for name in ("cleaned/records.json", "quarantine/quarantine_structural.json", "analysis/inventory.json",
                 "analysis/lists.json", "analysis/snapshots.json", "analysis/historical-occurrences.json",
                 "analysis/reduced-references.json", "reports/alternative-addresses.json", "reports/summary.json"):
        inputs[name] = load_private(previous / name)
    rows = inputs["cleaned/records.json"][0] + inputs["quarantine/quarantine_structural.json"][0]
    old_stats = inputs["reports/summary.json"][0]
    if len(rows) != old_stats["occurrences"] or len({r["trace_id"] for r in rows}) != len(rows):
        raise ValueError("No concilian las apariciones de la limpieza anterior.")
    inventory = inputs["analysis/inventory.json"][0]
    verified_copies = 0
    for entry in inventory:
        if entry["role"] == "unavailable":
            continue
        copied = Path(entry["private_copy"])
        if copied.is_symlink() or not copied.is_file() or copied.stat().st_uid != os.getuid() or stat.S_IMODE(copied.stat().st_mode) & 0o077:
            raise ValueError("Una copia de entrada no es privada o no existe.")
        if digest(copied.read_bytes()) != entry["sha256"]:
            raise ValueError("La huella de una copia de entrada no coincide.")
        verified_copies += 1
    groups, classified, review, structural, comparisons, stats = consolidate(rows)
    stats.update({"inventoried_files": len(inventory), "verified_input_copies": verified_copies,
                  "unavailable_files": sum(f["role"] == "unavailable" for f in inventory),
                  "inventory_roles": dict(sorted(Counter(f["role"] for f in inventory).items())),
                  "processed_distinct_lists": len(inputs["analysis/lists.json"][0]),
                  "historical_reference_records_isolated": old_stats["historical_reference_records"],
                  "historical_hash_only_unrecoverable": old_stats["historical_hash_only_unrecoverable"]})
    for directory in ("categories", "categories/tv", "categories/radio", "quarantine", "traceability", "analysis", "reports"):
        prepare_directory(output / directory)
    destinations = {}
    for group in classified:
        for identifier in group["eligible_occurrence_ids"]:
            destinations[identifier] = {"destination": group["type"], "transmission_id": group["id"]}
    for group in review:
        for identifier in group["eligible_occurrence_ids"]:
            destinations[identifier] = {"destination": "classification_quarantine", "transmission_id": group["id"]}
    for row in structural:
        key, _ = comparison_url(row["url"])
        destinations[row["trace_id"]] = {"destination": "structural_quarantine",
                                         "transmission_id": digest(key.encode()) if key else None}
    if len(destinations) != len(rows):
        raise ValueError("Una aparición no tiene destino único.")
    for category in ("tv", "radio"):
        entries = [g for g in classified if g["type"] == category]
        write_json(output / f"categories/{category}/{category}.json", entries)
        write_m3u(output / f"categories/{category}/{category}.m3u",
                  [{**entry, **entry["presentation"]} for entry in entries])
    write_json(output / "quarantine/classification.json", review)
    write_json(output / "quarantine/structural.json", structural)
    write_json(output / "traceability/appearances.json", [{**r, **destinations[r["trace_id"]]} for r in rows])
    write_json(output / "traceability/url-comparison.json", comparisons)
    write_json(output / "traceability/transmissions.json", groups)
    write_json(output / "traceability/alternative-addresses.json", inputs["reports/alternative-addresses.json"][0])
    write_json(output / "traceability/conflicts.json", [
        {"transmission_id": g["id"], "conflicts": g["conflicts"], "occurrence_ids": g["occurrence_ids"]}
        for g in groups if g["conflicts"]])
    write_json(output / "analysis/source_inventory.json", inventory)
    write_json(output / "analysis/source_lists.json", inputs["analysis/lists.json"][0])
    write_json(output / "analysis/snapshots.json", inputs["analysis/snapshots.json"][0])
    write_json(output / "analysis/historical-occurrences.json", inputs["analysis/historical-occurrences.json"][0])
    write_json(output / "analysis/reduced-references.json", inputs["analysis/reduced-references.json"][0])
    write_json(output / "analysis/input_hashes.json", {
        "input_sha256": {name: h for name, (_, h) in inputs.items()},
        "consolidation_script_sha256": digest(Path(__file__).read_bytes()),
        "cleaning_script_sha256": digest(Path(__file__).with_name("clean.py").read_bytes()),
    })
    write_json(output / "reports/summary.json", stats)
    report = output / "reports/summary.md"
    if report.is_symlink():
        raise ValueError("El informe es un enlace simbólico.")
    report.write_text(
        "# Consolidación por URL\n\n"
        "Las equivalencias solo normalizan mayúsculas de esquema/dominio ASCII y puertos "
        "predeterminados exactos. Rutas, parámetros y fragmentos se conservan. "
        "Los conflictos de tipo sin evidencia técnica concluyente quedan en cuarentena. "
        "Las listas reducidas permanecen aisladas y no establecen clasificaciones.\n\n"
        "Apariciones = transmisiones clasificadas + repeticiones absorbidas de estas "
        "+ apariciones en cuarentena de clasificación + apariciones en cuarentena estructural.\n\n"
        "```json\n" + json.dumps(stats, ensure_ascii=False, indent=2, sort_keys=True) + "\n```\n",
        encoding="utf-8")
    report.chmod(0o600)
    return stats


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--previous", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--project", required=True, type=Path)
    args = parser.parse_args()
    print(json.dumps(run(args.previous, args.output, args.project.resolve()), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError) as error:
        print(f"No se pudo completar la consolidación: {error}", file=sys.stderr)
        sys.exit(1)
