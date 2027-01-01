import contextlib
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest import mock


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import classify_inventory
from clean import digest


class ClassificationTests(unittest.TestCase):
    def test_technical_evidence_rejects_images_and_unverified_types(self):
        image = {"analysis_version": 4, "content_type": "image/jpeg",
                 "streams": [{"codec_type": "video"}], "type": "tv"}
        self.assertIsNone(classify_inventory.technical_kind(image))
        audio = {"type": "radio", "reason": "audio_track_in_elementary_audio_stream", "format": "mp3",
                 "streams": [{"codec_type": "audio"}]}
        self.assertEqual(classify_inventory.technical_kind(audio), "radio")
        self.assertIsNone(classify_inventory.technical_kind({**audio, "streams": []}))

    def test_imported_inventory_is_classified_without_activating_or_losing_rows(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source, previous, output, project, input_dir = (
                root / name for name in ("source", "previous", "output", "project", "input"))
            for path in (source, previous, output, project, input_dir):
                path.mkdir(mode=0o700)
            (source / "import-plan.json").write_text("{}")
            (source / "import-plan.json").chmod(0o600)
            (previous / "checks.sqlite").write_bytes(b"fixture")
            (previous / "analysis").mkdir()
            (previous / "analysis/distinct_stream_urls.json").write_bytes(b"groups")
            inventory = input_dir / "inventory.sqlite"
            with contextlib.closing(sqlite3.connect(inventory)) as db:
                db.executescript("""
                    CREATE TABLE metadata (key TEXT PRIMARY KEY,value TEXT);
                    CREATE TABLE appearances (
                        id TEXT PRIMARY KEY, source_id TEXT, source_sha256 TEXT, ordinal INTEGER,
                        line_number INTEGER, media_scope TEXT, media_type TEXT, url TEXT, url_valid INTEGER,
                        name TEXT, identifier TEXT, logo TEXT, country TEXT, language TEXT,
                        group_name TEXT, malformed INTEGER, evidence_json TEXT, original_json TEXT, attributes_json TEXT
                    );
                    CREATE TABLE historical_records (
                        id TEXT PRIMARY KEY,source_table TEXT,source_id TEXT,url_hash TEXT,record_json TEXT
                    );
                    CREATE TABLE historical_hash_candidates (hash_record_id TEXT,candidate_record_id TEXT);
                """)
                def row(identifier, url, kind, scope="live", valid=1):
                    return (identifier, "source", "sha", int(identifier), int(identifier) + 1,
                            scope, kind, url, valid, "Name" + identifier, "", "", "", "", "", 0, "[]",
                            json.dumps({"directives": ["#EXTVLCOPT:http-user-agent=fixture"]}),
                            json.dumps({"custom": "value"}))
                db.executemany("INSERT INTO appearances VALUES (" + ",".join("?" * 19) + ")", [
                    row("1", "https://example.test/a", "radio"),
                    row("2", "https://example.test/a", "unclassified"),
                    row("3", "https://example.test/b", "unclassified"),
                    row("4", "https://example.test/c", "tv"),
                    row("5", "https://example.test/c", "radio"),
                    row("6", "https://example.test/movie", "vod", "vod"),
                    row("7", "", "unclassified", valid=0),
                    row("8", "https://EXAMPLE.test/a", "radio"),
                ])
                db.execute("UPDATE appearances SET identifier='shared' WHERE id IN ('1','8')")
                db.commit()
            inventory.chmod(0o600)
            url = "https://example.test/b"
            video = {"type": "tv", "analysis_version": 4, "content_type": "video/mp2t",
                     "streams": [{"codec_type": "video"}], "redirects": [{"url_id": digest(url.encode())}]}
            other_url = {**video, "redirects": [{"url_id": digest(b"another-url")}]}
            with mock.patch.object(classify_inventory, "prior_evidence",
                                   return_value=({url: "old"}, {"old": [video, other_url]},
                                                 {"checks_sha256": digest(b"fixture"),
                                                  "groups_sha256": digest(b"groups")})):
                summary = classify_inventory.build(inventory, source, previous, output, project)
            self.assertEqual(summary["appearances"], 8)
            self.assertEqual(summary["radio_groups"], 2)
            self.assertEqual(summary["tv_groups"], 1)
            self.assertEqual(summary["classification_quarantine_appearances"], 2)
            self.assertEqual(summary["structural_appearances"], 1)
            self.assertEqual(summary["vod_appearances"], 1)
            self.assertFalse(summary["activation_performed"])
            self.assertEqual(summary["playback_tests_executed"], 0)
            with contextlib.closing(sqlite3.connect(output / "classified.sqlite")) as db:
                self.assertEqual(db.execute("SELECT COUNT(*) FROM stage3_members").fetchone()[0], 8)
                self.assertEqual(db.execute("SELECT COUNT(*) FROM stage3_groups").fetchone()[0], 5)
                self.assertEqual(db.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            tv = json.loads((output / "tv.json").read_bytes())
            self.assertEqual(len(tv[0]["historical_observations"]), 1)
            self.assertEqual(tv[0]["playback_verification"], "not_tested_in_stage")
            self.assertIn('#EXTVLCOPT:http-user-agent=fixture', (output / "tv.m3u").read_text())
            self.assertIn('custom="value"', (output / "tv.m3u").read_text())
            self.assertEqual(len(json.loads((output / "normalized_url_matches.json").read_bytes())), 1)
            self.assertEqual(len(json.loads((output / "alternative_url_candidates.json").read_bytes())), 1)
            self.assertEqual(os.stat(output / "tv.m3u").st_mode & 0o077, 0)

    def test_playlist_conflict_is_not_resolved_by_name(self):
        rows = [{"media_type": "tv", "evidence_json": "[]"},
                {"media_type": "radio", "evidence_json": "[]"}]
        result = classify_inventory.classify_group("live", rows, [])
        self.assertEqual(result[0], "unclassified")
        self.assertIn("contradictory_playlist_metadata", result[3])


if __name__ == "__main__":
    unittest.main()
