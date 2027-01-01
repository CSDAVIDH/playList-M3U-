#!/usr/bin/env python3
"""Exportaciones privadas de inventario, comparación y evidencia."""

from collections import Counter, defaultdict
import hashlib
from pathlib import Path

from clean import digest, sensitive_url, url_analysis, valid_url, write_json
from consolidate_urls import comparison_url, prepare_directory


def original_integrity(item):
    path = Path(item["path"])
    try:
        if path.is_symlink() or not path.is_file() or not item.get("sha256"):
            return "not_verifiable"
        with path.open("rb") as file:
            actual = hashlib.file_digest(file, "sha256").hexdigest()
        return "unchanged" if actual == item["sha256"] else "changed"
    except OSError:
        return "not_verifiable"


def reference_appearances(references):
    rows = []
    for source in references:
        for ordinal, original in enumerate(source["records"]):
            if not isinstance(original, dict):
                continue
            url = original.get("streamUrl") or original.get("url") or ""
            identifier = digest(f'reference\0{source["sha256"]}\0{ordinal}'.encode())
            rows.append({
                "trace_id": identifier, "source_role": "isolated_historical_reference",
                "source_sha256": source["sha256"], "origin": source["paths"], "ordinal": ordinal,
                "name": original.get("name") or original.get("originalName") or "",
                "url": url, "logo": original.get("logo") or "", "country": original.get("country") or "",
                "language": original.get("language") or "", "group": original.get("category") or "",
                "original": original, "type": "unclassified", "classification": "provisional",
                "confidence": "low", "verification": "pending", "availability": "not_verifiable",
                "destination": "isolated_reference", "reason": "historical_reference_not_authoritative",
            })
    return rows


def url_index(appearances, references, canonical_ids):
    entries = defaultdict(list)

    def add(url, trace_id, role, field):
        if isinstance(url, str) and url:
            entries[url].append({"trace_id": trace_id, "role": role, "field": field})

    for row in appearances:
        add(row["url"], row["trace_id"], "source", "url")
    for row in references:
        add(row["url"], row["trace_id"], "isolated_reference", "url")
        alternatives = row["original"].get("streamAlternatives")
        if isinstance(alternatives, list):
            for position, alternative in enumerate(alternatives):
                if isinstance(alternative, dict):
                    add(alternative.get("url"), row["trace_id"], "isolated_reference",
                        f"streamAlternatives[{position}].url")
    result = []
    normalized = defaultdict(list)
    for url, links in sorted(entries.items()):
        key, steps = comparison_url(url)
        item = {"id": digest(url.encode()), "url": url, "valid": valid_url(url),
                "comparison_url": key, "normalization_steps": steps,
                "canonical_transmission_id": canonical_ids.get(key),
                "occurrence_ids": sorted({link["trace_id"] for link in links}), "links": links}
        result.append(item)
        if key is not None:
            normalized[key].append(item)
    return result, normalized


def unclassified(group):
    return {**group, "type": "unclassified", "classification": "provisional",
            "confidence": group["confidence"] or "low", "verification": "pending",
            "quarantine_reason": group["quarantine_reason"] or "insufficient_type_evidence"}


def status_codes(check):
    redirects = check.get("redirects")
    if isinstance(redirects, list):
        codes = [item["http_status"] for item in redirects if isinstance(item, dict)
                 and item.get("http_status") is not None]
        if codes:
            return codes
    status = check.get("http_status")
    return [status] if status is not None else []


def interpret_status(status):
    if status in (200, 206):
        return "successful_response_not_playback_confirmation"
    if 300 <= status < 400:
        return "redirect"
    if status in (401, 403):
        return "authorization_required_or_access_denied"
    if status in (404, 410):
        return "not_found_or_gone"
    if status == 429:
        return "rate_limited"
    if 500 <= status < 600:
        return "server_error"
    return "other_http_status"


def observation(group):
    checks = group["technical_checks"]
    statuses = [code for check in checks for code in status_codes(check)]
    return {
        "transmission_id": group["id"], "original_urls": group["original_urls"],
        "observations": checks, "http_statuses": statuses,
        "http_interpretations": sorted({interpret_status(code) for code in statuses}),
        "missing_historical_measurements": "size_headers_or_duration_not_invented_when_unrecorded",
        "reason": None if checks else "pending_or_no_previous_observation",
    }


def media(group):
    checks = group["technical_checks"]
    return {
        "transmission_id": group["id"], "type": group["type"] or "unclassified",
        "classification": group["classification"] or "provisional", "confidence": group["confidence"],
        "verification": group["verification"], "evidence": group["classification_evidence"],
        "formats": sorted({check["format"] for check in checks if check.get("format")}),
        "tracks": [track for check in checks for track in check.get("streams", [])],
        "manifest_valid": any(check.get("manifest_valid") is True for check in checks) or None,
        "segment_accessible": (True if any(check.get("segment_accessible") is True or
                                           (check.get("format") == "hls" and check.get("streams"))
                                           for check in checks) else None),
        "playback_confirmed": False,
    }


def persistence(group):
    checks = group["technical_checks"]
    available = [check for check in checks if check.get("http_status") in (200, 206)]
    return {
        "transmission_id": group["id"], "availability": group["availability"],
        "available_observations": len(available),
        "distinct_observation_times": len({check.get("checked_at") for check in available if check.get("checked_at")}),
        "stability": "not_established", "playback_confirmed": False,
    }


def write_inventory_outputs(output, appearances, groups, classified, structural, comparisons,
                            inventory, source_lists, references, alternatives, stats):
    output = Path(output)
    for directory in ("inventory", "catalog"):
        prepare_directory(output / directory)
    reference_rows = reference_appearances(references)
    canonical_ids = {group["comparison_url"]: group["id"] for group in groups}
    unique_urls, normalized = url_index(appearances, reference_rows, canonical_ids)
    additional = []
    for key, items in sorted(normalized.items()):
        if key not in canonical_ids:
            local_only = any(sensitive_url(item["url"]) for item in items)
            additional.append({
                "id": digest(key.encode()), "comparison_url": key,
                "original_urls": [item["url"] for item in items],
                "occurrence_ids": sorted({trace for item in items for trace in item["occurrence_ids"]}),
                "source_role": "isolated_historical_reference", "type": "unclassified",
                "classification": "provisional", "confidence": "low", "verification": "pending",
                "availability": "not_verifiable", "quarantine_reason": "historical_reference_not_authoritative",
                "local_url_analysis": [url_analysis(item["url"]) for item in items],
                "network_reason": ("sensitive_destination_not_attempted" if local_only
                                   else "isolated_historical_reference_not_network_checked"),
            })
    canonical_appearances = [{**row, "source_role": "original_source"} for row in appearances]
    write_json(output / "inventory/all_appearances.json", canonical_appearances + reference_rows)
    write_json(output / "inventory/all_unique_urls.json", unique_urls)
    treatments = {"duplicate_playlist": "duplicate_of_incorporated_capture",
                  "other_json": "non_playlist_json", "reduced_reference": "isolated_reference",
                  "sqlite": "read_only_snapshot_or_history"}
    source_files = [{**item, "inventory_treatment": treatments.get(item["role"], item["role"]),
                     "original_integrity": original_integrity(item),
                     "copy_integrity": "verified" if item["role"] != "unavailable" else "not_verifiable"}
                    for item in inventory]
    write_json(output / "inventory/source_files.json", source_files)
    reference_links = sum(len(item["links"]) for item in unique_urls) - sum(
        bool(row["url"]) for row in appearances) - sum(bool(row["url"]) for row in reference_rows)
    inventory_summary = {
        "source_files_inventoried": len(inventory),
        "source_files_by_role": dict(sorted(Counter(item["role"] for item in inventory).items())),
        "original_integrity": dict(sorted(Counter(item["original_integrity"] for item in source_files).items())),
        "verified_input_copies": stats["hash_recovery"]["verified_copies_searched"],
        "distinct_source_captures": len(source_lists),
        "source_capture_appearances": sum(item["parsed"] for item in source_lists),
        "selected_appearances_from_backup_databases": sum(
            item["parsed"] for item in source_lists
            if Path(item["origin"].split("#", 1)[0]).suffix.lower() in (".sqlite", ".sqlite3", ".db", ".db3")
            and Path(item["origin"].split("#", 1)[0]).name != "source-audit-phase5.sqlite"),
        "source_appearances": len(appearances), "isolated_reference_appearances": len(reference_rows),
        "all_appearances": len(appearances) + len(reference_rows),
        "exact_original_urls": len(unique_urls), "valid_exact_urls": sum(item["valid"] for item in unique_urls),
        "invalid_exact_urls": sum(not item["valid"] for item in unique_urls),
        "safe_normalized_urls": len(normalized), "canonical_url_groups": len(groups),
        "isolated_reference_only_url_groups": len(additional),
        "missing_source_url_appearances": sum(not row["url"] for row in appearances),
        "invalid_source_url_appearances": sum(not valid_url(row["url"]) for row in appearances),
        "reference_alternative_links": reference_links,
        "hash_only_original_urls_proven": stats["hash_recovery"]["original_urls_proven"],
        "unprocessed_canonical_url_groups": stats["unprocessed_url_groups"],
        "isolated_reference_only_not_network_checked": len(additional),
    }
    write_json(output / "inventory/inventory_summary.json", inventory_summary)

    duplicates = [item for item in unique_urls if len(item["occurrence_ids"]) > 1]
    normalized_matches = [
        {"comparison_url": key, "original_urls": [item["url"] for item in items],
         "occurrence_ids": sorted({trace for item in items for trace in item["occurrence_ids"]})}
        for key, items in sorted(normalized.items()) if len(items) > 1]
    write_json(output / "analysis/exact_url_duplicates.json", duplicates)
    write_json(output / "analysis/normalized_url_matches.json", normalized_matches)
    write_json(output / "analysis/distinct_stream_urls.json", [
        {"id": group["id"], "comparison_url": group["comparison_url"], "url": group["url"],
         "original_urls": group["original_urls"], "occurrence_ids": group["occurrence_ids"]}
        for group in groups] + additional)
    write_json(output / "analysis/alternative_url_candidates.json", {
        "isolated_historical_candidates": alternatives, "reference_only_url_groups": additional})
    conflicts = [{"transmission_id": group["id"], "conflicts": group["conflicts"],
                  "metadata_variants": group["metadata_variants"], "occurrence_ids": group["occurrence_ids"]}
                 for group in groups if group["conflicts"]]
    write_json(output / "analysis/url_conflicts.json", conflicts)
    write_json(output / "analysis/metadata_conflicts.json", conflicts)

    missing_observations = [{"transmission_id": item["id"], "original_urls": item["original_urls"],
                             "observations": [], "http_statuses": [],
                             "reason": item["network_reason"]} for item in additional]
    invalid = [item for item in unique_urls if not item["valid"]]
    invalid_observations = [{"transmission_id": item["id"], "original_urls": [item["url"]],
                             "identifier_kind": "invalid_original_url", "observations": [],
                             "http_statuses": [], "reason": "invalid_url_structure"}
                            for item in invalid]
    write_json(output / "analysis/http_observations.json",
               [observation(group) for group in groups] + missing_observations + invalid_observations)
    write_json(output / "analysis/media_identification.json", [media(group) for group in groups] + [
        {"transmission_id": item["id"], "type": "unclassified", "classification": "provisional",
         "confidence": "low", "verification": "pending", "evidence": [],
         "formats": [], "tracks": [], "manifest_valid": None, "segment_accessible": None,
         "playback_confirmed": False} for item in additional + invalid])
    write_json(output / "analysis/persistence_results.json", [persistence(group) for group in groups] + [
        {"transmission_id": item["id"], "availability": "not_verifiable", "available_observations": 0,
         "distinct_observation_times": 0, "stability": "not_established", "playback_confirmed": False}
        for item in additional + invalid])
    write_json(output / "analysis/availability_status.json", [
        {"transmission_id": group["id"], "availability": group["availability"],
         "reason": (group["technical_checks"][-1].get("reason") if group["technical_checks"]
                    else "pending_or_no_previous_observation")} for group in groups] + [
        {"transmission_id": item["id"], "availability": "not_verifiable",
         "reason": item["network_reason"]} for item in additional] + [
        {"transmission_id": item["id"], "availability": "not_verifiable", "reason": "invalid_url_structure"}
        for item in invalid])

    for kind in ("tv", "radio"):
        write_json(output / f"categories/{kind}/classified_sources.json",
                   [group for group in classified if group["type"] == kind])
    unidentified = [unclassified(group) for group in groups if not group["type"]] + additional
    write_json(output / "quarantine/unclassified_sources.json", unidentified)
    write_json(output / "quarantine/unclassified.json", unidentified)
    write_json(output / "quarantine/authorization_required.json",
               [group for group in groups if group["availability"] == "authorization_required"])
    write_json(output / "quarantine/not_recovered.json", [row for row in structural if not valid_url(row["url"])])
    write_json(output / "catalog/master_inventory.json", {
        "canonical_sources": groups, "isolated_reference_only_sources": additional,
        "isolated_reference_appearances": reference_rows,
        "structural_appearances": structural, "all_appearances_file": "../inventory/all_appearances.json",
        "all_unique_urls_file": "../inventory/all_unique_urls.json",
    })
    inventory_summary.update({
        "exact_duplicate_url_groups": len(duplicates),
        "exact_duplicate_primary_url_groups": sum(
            count > 1 for count in Counter(row["url"] for row in appearances + reference_rows if row["url"]).values()),
        "exact_repeated_appearances": (
            sum(bool(row["url"]) for row in appearances + reference_rows)
            - len({row["url"] for row in appearances + reference_rows if row["url"]})),
        "exact_repeated_appearance_url_links": sum(len(item["occurrence_ids"]) - 1 for item in duplicates),
        "normalized_match_groups": len(normalized_matches), "conflict_groups": len(conflicts),
    })
    write_json(output / "inventory/inventory_summary.json", inventory_summary)
    return inventory_summary
