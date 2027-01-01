import csv
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import export_stage4


class FinalExportTests(unittest.TestCase):
    def test_explicit_24_7_is_only_a_candidate_and_themes_can_overlap(self):
        group = {"type": "tv", "metadata_variants": {"name": ["Films 24/7"], "group_name": ["Series"]}}
        result = export_stage4.assessment(group)
        self.assertEqual(result["modality"], "linear_24_7_candidate")
        self.assertEqual(result["modality_confidence"], "provisional")
        self.assertEqual(set(result["thematic_subtype_candidates"]), {"movies", "series"})
        self.assertEqual(result["operational_status"], "PENDING")
        self.assertFalse(result["playback_verified"])
        self.assertEqual(export_stage4.assessment({
            "type": "tv", "metadata_variants": {"name": ["Movies"], "group_name": []}
        })["modality"], "linear_unspecified")

    def test_csv_formula_input_is_neutralized(self):
        self.assertEqual(export_stage4.csv_safe("=1+1"), "'=1+1")
        self.assertEqual(export_stage4.csv_safe("  =1+1"), "'  =1+1")
        self.assertEqual(export_stage4.csv_safe("normal"), "normal")

    def test_unavailable_source_reason_uses_specific_http_evidence(self):
        row = {"destination": "classification_quarantine"}
        group = {"deep_recovery_status": "checked", "deep_recovery_observation": {
            "http_status": 404, "checked_at": "2027-01-01T10:00:00+00:00",
            "reason": "response_without_media_sample"}}
        self.assertEqual(export_stage4.entry_reason(row, group),
                         ("resource_not_found_or_removed", "preserve_identity_and_review_existing_alternatives"))

    def test_exports_preserve_all_appearances_and_separate_vod(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source, output, project = (root / name for name in ("source", "output", "project"))
            for path in (source, output, project):
                path.mkdir(mode=0o700)
            database = source / "classified.sqlite"
            with closing(sqlite3.connect(database)) as db:
                db.executescript("""
                    CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT);
                    CREATE TABLE appearances(id TEXT PRIMARY KEY,source_id TEXT,source_sha256 TEXT,
                        ordinal INTEGER,line_number INTEGER,name TEXT,url TEXT,identifier TEXT,logo TEXT,
                        country TEXT,language TEXT,group_name TEXT);
                    CREATE TABLE stage3_members(appearance_id TEXT,group_id TEXT,destination TEXT,reason TEXT);
                    CREATE TABLE stage3_groups(id TEXT PRIMARY KEY,metadata_json TEXT);
                    CREATE TABLE vod_details(appearance_id TEXT,title TEXT,kind TEXT,series_name TEXT,
                        season INTEGER,episode INTEGER);
                    CREATE TABLE exact_urls(url TEXT);
                    CREATE TABLE historical_records(id TEXT,source_table TEXT,source_id TEXT,url_hash TEXT);
                    CREATE TABLE historical_hash_candidates(hash_record_id TEXT);
                    CREATE TABLE stage3_hash_candidates(historical_record_id TEXT);
                """)
                for table in export_stage4.TABLES:
                    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone():
                        db.execute(f'CREATE TABLE "{table}"(id TEXT)')
                db.executemany("INSERT INTO metadata VALUES (?,?)", [
                    ("summary", json.dumps({"unavailable_sources": ["missing"]})),
                    ("deep_recovery_summary", json.dumps({"pending_checks": 1}))])
                rows = [
                    ("1", "tv", "https://example.test/tv", "TV 24/7"),
                    ("2", "radio", "https://example.test/radio", "Radio"),
                    ("3", "vod", "https://example.test/movie", "Movie"),
                    ("4", "unclassified", "https://example.test/unknown", "=Unclassified"),
                ]
                for ordinal, (identifier, kind, url, name) in enumerate(rows):
                    group = {
                        "id": identifier, "type": kind, "url": url, "classification": "provisional",
                        "confidence": "medium", "display": {"name": name}, "presentation_attributes": {},
                        "presentation_directives": [], "metadata_variants": {"name": [name], "group_name": []},
                        "deep_recovery_status": "host_cooldown",
                    }
                    db.execute("INSERT INTO stage3_groups VALUES (?,?)", (identifier, json.dumps(group)))
                    db.execute("INSERT INTO appearances VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", (
                        identifier, "source", "sha", ordinal, ordinal + 1, name, url, "", "", "", "", ""))
                    db.execute("INSERT INTO stage3_members VALUES (?,?,?,?)", (
                        identifier, identifier, "classification_quarantine" if kind == "unclassified" else kind, None))
                    db.execute("INSERT INTO exact_urls VALUES (?)", (url,))
                db.execute("INSERT INTO vod_details VALUES ('3','Movie','movie',NULL,NULL,NULL)")
                db.execute("INSERT INTO appearances VALUES ('5','source','sha',5,6,'No URL','','','','','','')")
                db.execute("INSERT INTO stage3_members VALUES ('5',NULL,'structural_quarantine','invalid')")
                db.commit()
            database.chmod(0o600)
            (source / "alternative_url_candidates.json").write_text("[]")
            (source / "alternative_url_candidates.json").chmod(0o600)
            summary = export_stage4.create_exports(database, output, project)
            self.assertEqual(summary["appearances"], 5)
            self.assertEqual(summary["operational_status"]["PENDING"], 5)
            final = output / "final"
            self.assertEqual(len(json.loads((final / "VOD_FINAL.json").read_text())), 1)
            with (final / "CUARENTENA_FINAL.csv").open(newline="") as file:
                rows = list(csv.DictReader(file))
            self.assertEqual(len(rows), 2)
            self.assertEqual(rows[0]["name"], "'=Unclassified")
            self.assertEqual(rows[0]["reason"], "host_cooldown")
            self.assertEqual(len(json.loads((final / "INVENTARIO_FINAL.json").read_text())["tables"]["appearances"]), 5)
            with (final / "INCIDENCIAS_FINAL.csv").open(newline="") as file:
                rows = list(csv.DictReader(file))
            self.assertEqual(rows[-1]["source_id"], "missing")
            self.assertEqual(rows[-1]["reason"], "source_unavailable")


if __name__ == "__main__":
    unittest.main()
