import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest import mock


SPEC = importlib.util.spec_from_file_location("clean", Path(__file__).parents[1] / "scripts" / "clean.py")
clean = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(clean)
sys.modules["clean"] = clean
PROBE_SPEC = importlib.util.spec_from_file_location("probe", Path(__file__).parents[1] / "scripts" / "probe.py")
probe = importlib.util.module_from_spec(PROBE_SPEC)
PROBE_SPEC.loader.exec_module(probe)


class CleaningTests(unittest.TestCase):
    def test_m3u_and_json_preserve_originals_and_alternatives(self):
        rows = clean.m3u_records(
            b'#EXTM3U\n#EXTINF:-1 tvg-id="station" group-title="Radio",  Test  Radio  \n'
            b'#EXTVLCOPT:http-user-agent=example\nhttps://example.test/a\n'
            b'#EXTINF:-1,Missing\n'
        )
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]["name"], "  Test  Radio  ")
        self.assertEqual(rows[0]["original"]["directives"], ["#EXTVLCOPT:http-user-agent=example"])
        self.assertTrue(rows[1]["malformed"])
        doc = {"records": [{"name": "TV", "streamUrl": "https://example.test/tv",
                            "streamAlternatives": ["https://example.test/alt"]}]}
        result = clean.json_records(json.dumps(doc).encode())
        self.assertEqual(result[0]["original"]["streamAlternatives"], ["https://example.test/alt"])

    def test_classification_is_conservative(self):
        self.assertEqual(clean.classify("tdt-radio", "", {}), "radio")
        self.assertEqual(clean.classify("unknown", "Televisión", {}), "tv")
        self.assertEqual(clean.classify("unknown", "", {"type": "radio"}), "radio")
        self.assertEqual(clean.classify("unknown", "Radio TV", {}), "unclassified")
        self.assertEqual(clean.classify("unknown", "Music", {}), "unclassified")

    def test_invalid_urls_are_not_repaired(self):
        self.assertFalse(clean.valid_url(" https://example.test/x "))
        self.assertFalse(clean.valid_url("https://example.test:99999/x"))
        self.assertTrue(clean.sensitive_url("https://example.test/x?token=private"))
        self.assertEqual(clean.text("  Canal   Uno  "), "Canal Uno")

    def test_dry_run_apply_and_repeated_run(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            project = root / "project"
            project.mkdir()
            source = project / "list.m3u8"
            source.write_text(
                '#EXTM3U\n'
                '#EXTINF:-1 group-title="Radio",  Emisora  Uno\nhttps://example.test/a?token=hidden\n'
                '#EXTINF:-1 group-title="Radio",  Emisora  Uno\nhttps://example.test/a?token=hidden\n'
                '#EXTINF:-1,  Emisora  Uno\nhttps://example.test/other\n'
                '#EXTINF:-1,No URL\n',
                encoding="utf-8",
            )
            historic = project / "live-tv.json"
            historic.write_text(json.dumps({"records": [{"name": "historical", "streamUrl": "https://example.test/h"}]}))
            sha_before = hashlib.sha256(source.read_bytes()).digest()
            out = root / "private"
            out.mkdir(mode=0o700)
            before = set(root.rglob("*"))
            with contextlib.redirect_stdout(io.StringIO()):
                clean.main(["dry-run", "--project", str(project)])
            self.assertEqual(before, set(root.rglob("*")))
            with contextlib.redirect_stdout(io.StringIO()):
                clean.main(["apply", "--project", str(project), "--output", str(out)])
            summary = json.loads((out / "reports/summary.json").read_text())
            self.assertEqual(summary["occurrences"], 4)
            self.assertEqual(summary["quarantine"], 1)
            self.assertEqual(summary["kept_by_type"], {"radio": 2, "unclassified": 1})
            self.assertEqual(summary["exact_duplicate_occurrences"], 2)
            self.assertEqual(summary["possible_name_duplicate_occurrences"], 3)
            self.assertNotIn("hidden", (out / "reports/summary.json").read_text())
            self.assertEqual(len(json.loads((out / "reports/exclusions.json").read_text())), 2)
            self.assertEqual(len(json.loads((out / "reports/traceability.json").read_text())), 4)
            records = (out / "cleaned/records.json").read_bytes()
            with contextlib.redirect_stdout(io.StringIO()):
                clean.main(["apply", "--project", str(project), "--output", str(out)])
            self.assertEqual(records, (out / "cleaned/records.json").read_bytes())
            self.assertEqual(hashlib.sha256(source.read_bytes()).digest(), sha_before)
            self.assertFalse(os.stat(out / "cleaned/records.json").st_mode & 0o077)

    def test_rejects_non_private_output_and_output_inside_history(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            project = root / "project"
            project.mkdir()
            output = root / "public"
            output.mkdir()
            output.chmod(0o755)
            with self.assertRaises(ValueError):
                clean.private_root(output, project)
            output.chmod(0o700)
            with self.assertRaises(ValueError):
                clean.main(["apply", "--project", str(project), "--history", str(root), "--output", str(output)])

    def test_selects_latest_verified_snapshot_and_keeps_history(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "source-audit-phase5.sqlite"
            body = b'#EXTM3U\n#EXTINF:-1,One\nhttps://example.test/one\n'
            newer = b'#EXTM3U\n#EXTINF:-1,Two\nhttps://example.test/two\n'
            with contextlib.closing(sqlite3.connect(path)) as db, db:
                db.execute("CREATE TABLE sources (id TEXT, name TEXT, country TEXT)")
                db.execute("INSERT INTO sources VALUES ('test', 'Test', NULL)")
                for table in ("snapshots", "snapshot_attempts"):
                    db.execute(f"CREATE TABLE {table} (source_id TEXT, checked_at TEXT, outcome TEXT, "
                               "content_hash TEXT, body BLOB, parsed_entries INTEGER)")
                db.execute("INSERT INTO snapshots VALUES (?,?,?,?,?,?)",
                           ("test", "2024", "valid", clean.digest(body), body, 1))
                db.execute("INSERT INTO snapshot_attempts VALUES (?,?,?,?,?,?)",
                           ("test", "2025", "valid", clean.digest(newer), newer, 1))
                db.execute("INSERT INTO snapshot_attempts VALUES (?,?,?,?,?,?)",
                           ("test", "2026", "valid", "bad", newer, 1))
            lists, issues, history = clean.snapshot_lists(path)
            self.assertEqual(lists[0]["body"], newer)
            self.assertEqual(len(history), 3)
            self.assertEqual(issues["snapshot_attempts:hash_invalido"], 1)
            self.assertEqual(len(clean.snapshot_lists(path, all_versions=True)[0]), 2)

    def test_json_catalog_is_processed_without_fusing_alternatives(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "catalog.json").write_text(json.dumps({"records": [{
                "id": "original-id", "name": "Canal", "type": "tv", "streamUrl": "https://example.test/a",
                "streamAlternatives": ["https://example.test/b"],
            }]}))
            _, _, _, _, rows, stats = clean.inspect(root, None)
            self.assertEqual(stats["occurrences"], 1)
            self.assertEqual(rows[0]["type"], "tv")
            self.assertEqual(rows[0]["original_record_id"], "original-id")
            self.assertEqual(rows[0]["original"]["streamAlternatives"], ["https://example.test/b"])

    def test_evidence_priority_and_independent_availability(self):
        classify = clean.assessment
        self.assertEqual(classify("unknown", "Radio", {}, "https://example.test/live.m3u8")[0:4],
                         ("radio", "provisional", "medium", "pending"))
        self.assertEqual(classify("unknown", "", {}, "https://example.test/audio.mp3")[0], "unclassified")
        self.assertEqual(classify("unknown", "", {}, "https://example.test/live.m3u8", name="Radio One")[0],
                         "unclassified")
        self.assertEqual(classify("unknown", "", {}, "https://radio.example.test/live.m3u8",
                                  name="Radio One")[:4], ("radio", "provisional", "medium", "pending"))
        self.assertEqual(classify("unknown", "Radio", {"type": "tv"}, "https://example.test/a")[0],
                         "unclassified")
        self.assertEqual(classify("unknown", "Radio", {}, "https://example.test/a",
                                  {"video_tracks": 1})[:4], ("tv", "confirmed", "high", "verified"))
        self.assertEqual(classify("unknown", "TV", {}, "https://example.test/a",
                                  {"audio_tracks": 1, "video_tracks": 0, "tracks_complete": True})[:4],
                         ("radio", "confirmed", "high", "verified"))
        self.assertEqual(classify("unknown", "TV", {}, "https://example.test/a",
                                  {"audio_tracks": 1})[0], "tv")
        self.assertEqual(clean.availability(None), "not_verifiable")
        self.assertEqual(clean.availability({"http_status": 403}), "authorization_required")
        self.assertEqual(clean.availability({"http_status": None, "accessible": False,
                                             "outcome": "technical_failure"}), "no_response")
        self.assertEqual(clean.availability({"http_status": 200, "accessible": True,
                                             "format_identified": False, "outcome": "technical_failure"}),
                         "not_verifiable")
        self.assertEqual(clean.availability({"http_status": 206, "accessible": True,
                                             "format_identified": True, "outcome": "technical_media"}),
                         "available")

    def test_probe_does_not_send_sensitive_or_private_destinations(self):
        with mock.patch.object(probe.socket, "getaddrinfo") as resolve:
            result = probe.probe("https://example.test/stream?token=secret")
            self.assertEqual(result["outcome"], "deferred")
            resolve.assert_not_called()
        with mock.patch.object(probe.socket, "getaddrinfo",
                               return_value=[(2, 1, 6, "", ("127.0.0.1", 443))]), \
             mock.patch.object(probe.socket, "create_connection") as connect:
            self.assertEqual(probe.probe("https://example.test/path")["error"], "non_public_destination")
            connect.assert_not_called()

    def test_exact_consolidation_preserves_all_appearances(self):
        body = b'#EXTM3U\n#EXTINF:-1 group-title="Radio",One\nhttps://example.test/a\n'
        item = clean.m3u_records(body)[0]
        source = {"source": "a", "sha256": clean.digest(body), "origin": "first", "country": "", "snapshot": None}
        first = clean.record(source, item, 0)
        second = clean.record({**source, "source": "b", "origin": "second"}, item, 0)
        different = clean.record(source, clean.m3u_records(body.replace(b",One", b",Other"))[0], 1)
        alternate = clean.record(source, clean.m3u_records(body.replace(b"/a\n", b"/b\n"))[0], 2)
        groups = clean.consolidate([first, second, different, alternate])
        self.assertEqual(len(groups), 3)
        self.assertEqual(groups[0]["occurrence_ids"], [first["trace_id"], second["trace_id"]])
        self.assertNotEqual(groups[1]["url"], groups[2]["url"])

    def test_exact_url_propagates_only_media_type_not_identity(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "list.m3u").write_text(
                '#EXTM3U\n#EXTINF:-1 group-title="Radio",One\nhttps://example.test/a\n'
                '#EXTINF:-1,Other\nhttps://example.test/a\n'
                '#EXTINF:-1 group-title="TV",Different\nhttps://example.test/b\n'
                '#EXTINF:-1 group-title="Radio",Conflict\nhttps://example.test/b\n')
            _, _, _, _, rows, _ = clean.inspect(root, None)
            self.assertEqual([r["type"] for r in rows], ["radio", "radio", "unclassified", "unclassified"])
            self.assertTrue(any(e["basis"] == "same_exact_url" for e in rows[1]["evidence"]))
            self.assertEqual(len(clean.consolidate(rows[:2])), 2)

    def test_historical_hash_only_record_is_preserved(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            history = root / "iptv-audit.sqlite"
            stage = root / "source-audit-phase5.sqlite"
            with contextlib.closing(sqlite3.connect(stage)) as db, db:
                db.execute("CREATE TABLE entries (source_id TEXT, url_hash TEXT, original_url TEXT)")
                db.execute("INSERT INTO entries VALUES ('a','known','https://example.test/a')")
            with contextlib.closing(sqlite3.connect(history)) as db, db:
                db.execute("CREATE TABLE occurrences (source_id TEXT, ordinal INTEGER, url_hash TEXT, tvg_id TEXT, "
                           "name TEXT, country TEXT, group_name TEXT, logo_hash TEXT)")
                db.execute("INSERT INTO occurrences VALUES ('a',0,'known','','One','','','')")
                db.execute("INSERT INTO occurrences VALUES ('a',1,'missing','','Lost','','','')")
            source = {"source": "a", "sha256": "abc", "origin": "fixture", "country": "", "snapshot": None}
            entry = clean.m3u_records(b"#EXTINF:-1,One\nhttps://example.test/a\n")[0]
            rows = [clean.record(source, entry, 0)]
            files = [{"path": str(history), "sha256": "dbhash", "role": "sqlite"},
                     {"path": str(stage), "role": "sqlite"}]
            result = clean.historical_occurrences(files, rows)
            self.assertEqual(result[0]["matching_trace_ids"], [rows[0]["trace_id"]])
            self.assertEqual(result[1]["unrecoverable_trace_id"], rows[1]["trace_id"])
            self.assertIn("url_historica_solo_hash", rows[1]["quarantine_reasons"])
            self.assertEqual(rows[1]["original"]["url_hash"], "missing")

    def test_alternatives_are_candidates_not_merged(self):
        body = (b'#EXTINF:-1 tvg-id="same",One\nhttps://example.test/a\n'
                b'#EXTINF:-1 tvg-id="same",One\nhttps://example.test/b\n')
        source = {"source": "a", "sha256": "abc", "origin": "fixture", "country": "", "snapshot": None}
        rows = [clean.record(source, item, i) for i, item in enumerate(clean.m3u_records(body))]
        candidates = clean.alternative_addresses(rows, [])
        self.assertEqual(len(candidates["possible_identifier_matches"]), 1)
        self.assertEqual(len(candidates["possible_identifier_matches"][0]["addresses"]), 2)
        self.assertEqual(len(clean.consolidate(rows)), 2)

    def test_unreadable_database_does_not_stop_other_sources(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "broken.sqlite").write_bytes(b"not a database")
            (root / "channel.m3u.bak").write_text(
                '#EXTINF:-1 group-title="TV",One\nhttps://example.test/a\n')
            files, _, _, _, rows, stats = clean.inspect(root, None)
            self.assertEqual(len(rows), 1)
            self.assertEqual(stats["unavailable_files"], 1)
            self.assertTrue(any(f["role"] == "unavailable" and "error" in f for f in files))


if __name__ == "__main__":
    unittest.main()
