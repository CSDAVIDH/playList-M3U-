import json
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
import sqlite3
import socket
import sys
import tempfile
import time
import unittest
from unittest import mock


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import deep_recovery
from clean import digest


class DeepRecoveryTests(unittest.TestCase):
    def test_selects_only_safe_urls_without_historical_attempts(self):
        groups = [
            {"id": "new", "type": "unclassified", "url": "https://example.test/new"},
            {"id": "old", "type": "unclassified", "url": "https://example.test/old"},
            {"id": "secret", "type": "unclassified", "url": "https://example.test/x?token=secret"},
            {"id": "tv", "type": "tv", "url": "https://example.test/tv"},
        ]
        candidates, reasons = deep_recovery.new_candidates(
            groups, {"https://example.test/old": "historical"}, {"historical": [{"reason": "TimeoutError"}]})
        self.assertEqual([group["id"] for group in candidates], ["new"])
        self.assertEqual(reasons["historical_check_not_repeated"], 1)
        self.assertEqual(reasons["sensitive_or_invalid_destination_not_attempted"], 1)

    def test_checkpoints_resume_and_defer_rate_limited_host(self):
        groups = [
            {"id": "a", "url": "https://first.example/a"},
            {"id": "b", "url": "https://first.example/b"},
            {"id": "c", "url": "https://second.example/c"},
        ]
        with closing(sqlite3.connect(":memory:")) as db:
            db.executescript("CREATE TABLE checks(id TEXT PRIMARY KEY, result TEXT);"
                             "CREATE TABLE host_cooldowns(id TEXT PRIMARY KEY, not_before REAL, strikes INTEGER);")

            def probe(url):
                if url.endswith("/a"):
                    return {"reason": "rate_limited", "redirects": [{
                        "host_id": digest(b"first.example"), "http_status": 429,
                        "backoff_strikes": 1, "retry_after_until": time.time() + 60}]}
                return {"reason": "no_tracks", "redirects": []}

            with mock.patch.object(deep_recovery.recover, "probe", side_effect=probe) as request:
                self.assertEqual(deep_recovery.run_checks(groups, db, 2), 1)
                self.assertEqual(deep_recovery.run_checks(groups, db, 2), 1)
                self.assertEqual(request.call_count, 2)
            self.assertEqual({row[0] for row in db.execute("SELECT id FROM checks")}, {"a", "c"})
            result = json.loads(db.execute("SELECT result FROM checks WHERE id='a'").fetchone()[0])
            self.assertEqual(result["reason"], "rate_limited")

    def test_only_old_unanswered_transient_errors_are_retryable(self):
        old = (datetime.now(timezone.utc) - timedelta(hours=3)).isoformat()
        recent = datetime.now(timezone.utc).isoformat()
        error = {"checked_at": old, "reason": "TimeoutError", "redirects": []}
        self.assertTrue(deep_recovery.retryable_history([error]))
        self.assertFalse(deep_recovery.retryable_history([{**error, "checked_at": recent}]))
        self.assertFalse(deep_recovery.retryable_history([error, {**error, "reason": "response_without_media_sample"}]))
        self.assertFalse(deep_recovery.retryable_history([{**error, "redirects": [{"http_status": 403}]}]))

    def test_access_denial_defers_other_urls_on_same_host(self):
        groups = [{"id": "a", "url": "https://first.example/a"},
                  {"id": "b", "url": "https://first.example/b"}]
        with closing(sqlite3.connect(":memory:")) as db:
            db.executescript("CREATE TABLE checks(id TEXT PRIMARY KEY, result TEXT);"
                             "CREATE TABLE host_cooldowns(id TEXT PRIMARY KEY, not_before REAL, strikes INTEGER);")
            denial = {"redirects": [{"http_status": 403, "host_id": digest(b"first.example")}]}
            with mock.patch.object(deep_recovery.recover, "probe", return_value=denial) as request:
                self.assertEqual(deep_recovery.run_checks(groups, db, 1), 1)
                self.assertEqual(request.call_count, 1)

    def test_long_redirect_cooldown_does_not_block_or_mark_check_complete(self):
        groups = [{"id": "a", "url": "https://first.example/a"},
                  {"id": "b", "url": "https://first.example/b"}]
        with closing(sqlite3.connect(":memory:")) as db:
            db.executescript("CREATE TABLE checks(id TEXT PRIMARY KEY, result TEXT);"
                             "CREATE TABLE host_cooldowns(id TEXT PRIMARY KEY, not_before REAL, strikes INTEGER);")
            with mock.patch.object(deep_recovery.recover, "probe", return_value={"reason": "HostDeferred"}):
                self.assertEqual(deep_recovery.run_checks(groups, db, 1), 2)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM checks").fetchone()[0], 0)
        host_id = digest(b"redirect.example")
        with mock.patch.dict(deep_recovery.recover.LAST_HOST_REQUEST, {host_id: time.monotonic() + 60}):
            with self.assertRaises(deep_recovery.HostDeferred):
                deep_recovery.wait_for_host_without_long_block("redirect.example")

    def test_redirect_cooldown_is_preserved_for_source_host(self):
        groups = [{"id": "a", "url": "https://first.example/a"}]
        with closing(sqlite3.connect(":memory:")) as db:
            db.executescript("CREATE TABLE checks(id TEXT PRIMARY KEY, result TEXT);"
                             "CREATE TABLE host_cooldowns(id TEXT PRIMARY KEY, not_before REAL, strikes INTEGER);")

            def probe(url):
                deep_recovery.THREAD_STATE.deferred_until = time.time() + 1800
                return {"reason": "HostDeferred"}

            with mock.patch.object(deep_recovery.recover, "probe", side_effect=probe):
                self.assertEqual(deep_recovery.run_checks(groups, db, 1), 1)
            not_before = db.execute("SELECT not_before FROM host_cooldowns").fetchone()[0]
            self.assertGreater(not_before - time.time(), 1700)

    def test_redirect_does_not_reset_origin_progressive_backoff(self):
        groups = [{"id": "a", "url": "https://first.example/a"}]
        origin = digest(b"first.example")
        with closing(sqlite3.connect(":memory:")) as db:
            db.executescript("CREATE TABLE checks(id TEXT PRIMARY KEY, result TEXT);"
                             "CREATE TABLE host_cooldowns(id TEXT PRIMARY KEY, not_before REAL, strikes INTEGER);")
            db.execute("INSERT INTO host_cooldowns VALUES (?,?,?)", (origin, time.time() - 1, 2))
            result = {"redirects": [
                {"host_id": origin, "http_status": 302, "backoff_strikes": 0},
                {"host_id": digest(b"redirect.example"), "http_status": 429, "backoff_strikes": 1,
                 "retry_after_until": time.time() + 60}]}
            with mock.patch.object(deep_recovery.recover, "probe", return_value=result), \
                 mock.patch.dict(deep_recovery.recover.HOST_STRIKES, {}, clear=True), \
                 mock.patch.dict(deep_recovery.recover.LAST_HOST_REQUEST, {}, clear=True):
                deep_recovery.run_checks(groups, db, 1)
            not_before, strikes = db.execute(
                "SELECT not_before,strikes FROM host_cooldowns WHERE id=?", (origin,)).fetchone()
            self.assertGreaterEqual(strikes, 3)
            self.assertGreater(not_before - time.time(), 230)

    def test_dns_results_and_errors_are_preserved(self):
        expected = [(None, None, None, None, ("192.0.2.1", 443))]
        self.assertEqual(deep_recovery.bounded_resolver(lambda host, port: expected, "example.test", 443), expected)
        resolver = mock.Mock(return_value=expected)
        self.assertEqual(deep_recovery.bounded_resolver(
            resolver, "example.test", 443, 0, socket.SOCK_STREAM), expected)
        resolver.assert_called_once_with("example.test", 443, 0, socket.SOCK_STREAM)
        with self.assertRaises(socket.gaierror):
            deep_recovery.bounded_resolver(mock.Mock(side_effect=socket.gaierror("failed")), "example.test", 443)

    def test_historical_manifest_review_requires_safe_attributable_evidence(self):
        url = "https://example.test/master.m3u8"
        checked = (datetime.now(timezone.utc) - timedelta(hours=3)).isoformat()
        hop = {"url_id": digest(url.encode()), "http_status": 200}
        history = [
            {"source_table": "checks", "format": "hls", "http_status": 200,
             "reason": "no_tracks_identified", "checked_at": checked, "redirects": [hop]},
            {"source_table": "manifest_reviews", "reason": "manifest_type_not_conclusive",
             "checked_at": checked, "redirects": [hop]},
        ]
        self.assertTrue(deep_recovery.reviewable_manifest(url, history))
        self.assertFalse(deep_recovery.reviewable_manifest(url, history + [{
            "checked_at": checked, "reason": "protected_manifest_not_followed", "redirects": [hop]}]))
        self.assertFalse(deep_recovery.reviewable_manifest(url, [{**history[0], "redirects": [{"url_id": "other"}]},
                                                                 history[1]]))

    def test_manifest_variants_find_video_without_treating_audio_as_radio(self):
        root = "https://example.test/master.m3u8"
        bodies = {
            root: b"#EXTM3U\naudio.m3u8\nvideo.m3u8\n",
            "https://example.test/audio.m3u8": b"#EXTM3U\naudio.ts\n",
            "https://example.test/video.m3u8": b"#EXTM3U\nvideo.ts\n",
            "https://example.test/audio.ts": b"audio",
            "https://example.test/video.ts": b"video",
        }

        def fetch(url):
            return ([{"url_id": digest(url.encode()), "http_status": 200,
                      "content_type": "application/octet-stream"}], url, bodies[url], None)

        def tracks(body):
            return ([{"codec_type": "video" if body == b"video" else "audio"}], "mpegts", None)

        with mock.patch.object(deep_recovery.recover, "fetch", side_effect=fetch), \
             mock.patch.object(deep_recovery.recover, "identify_tracks", side_effect=tracks):
            result = deep_recovery.probe_manifest_variants(root)
        self.assertEqual(result["type"], "tv")
        self.assertEqual(result["variant_requests"], 5)
        self.assertEqual(result["technical_playback"], "not_confirmed")

    def test_protected_manifest_is_not_followed(self):
        url = "https://example.test/master.m3u8"
        body = b'#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"\nsegment.ts\n'
        hop = {"url_id": digest(url.encode()), "http_status": 200, "content_type": "application/x-mpegURL"}
        with mock.patch.object(deep_recovery.recover, "fetch", return_value=([hop], url, body, None)) as fetch:
            result = deep_recovery.probe_manifest_variants(url)
        self.assertEqual(result["reason"], "protected_manifest_not_followed")
        self.assertEqual(fetch.call_count, 1)

    def test_export_preserves_appearances_and_original_urls(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            stage3 = root / "input" / "classified.sqlite"
            stage3.parent.mkdir()
            output = root / "output"
            output.mkdir()
            for name in ("structural_quarantine.json", "normalized_url_matches.json",
                         "alternative_url_candidates.json", "unresolved_historical_hashes.json",
                         "historical_hash_candidates.json"):
                path = stage3.parent / name
                path.write_text("[]")
                path.chmod(0o600)
            group = {
                "id": "g", "url": "https://example.test/a", "scope": "live", "type": "unclassified",
                "classification": "pending", "confidence": "low", "occurrence_ids": ["1", "2"],
                "historical_observations": [], "display": {"name": "Example"},
                "presentation_attributes": {}, "presentation_directives": [],
            }
            with closing(sqlite3.connect(stage3)) as db:
                db.executescript("""
                    CREATE TABLE appearances(id TEXT PRIMARY KEY, media_type TEXT, evidence_json TEXT);
                    CREATE TABLE stage3_groups(id TEXT PRIMARY KEY,media_type TEXT,classification TEXT,
                        confidence TEXT,evidence_json TEXT,metadata_json TEXT);
                    CREATE TABLE stage3_members(appearance_id TEXT PRIMARY KEY REFERENCES appearances(id),
                        group_id TEXT REFERENCES stage3_groups(id),destination TEXT,reason TEXT);
                    CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT);
                    INSERT INTO appearances VALUES('1','unclassified','[]'),('2','unclassified','[]'),
                        ('3','unclassified','[]');
                """)
                db.execute("INSERT INTO stage3_groups VALUES (?,?,?,?,?,?)",
                           ("g", "unclassified", "pending", "low", "[]", json.dumps(group)))
                db.executemany("INSERT INTO stage3_members VALUES (?,?,?,?)", [
                    ("1", "g", "classification_quarantine", "pending"),
                    ("2", "g", "classification_quarantine", "pending"),
                    ("3", None, "structural_quarantine", "invalid")])
                db.commit()
            stage3.chmod(0o600)
            video = {"analysis_version": 4, "streams": [{"codec_type": "video"}], "type": "tv",
                     "redirects": [{"url_id": digest(group["url"].encode())}]}
            with closing(sqlite3.connect(":memory:")) as state:
                state.execute("CREATE TABLE checks(id TEXT PRIMARY KEY,result TEXT)")
                state.execute("CREATE TABLE deferrals(id TEXT PRIMARY KEY,reason TEXT)")
                state.execute("INSERT INTO checks VALUES (?,?)", ("g", json.dumps(video)))
                summary = deep_recovery.export(stage3, output, state, [group], {}, 0, {})
            self.assertEqual(summary["recovered_tv_appearances"], 2)
            self.assertEqual(summary["appearances"], 3)
            self.assertFalse(summary["activation_performed"])
            self.assertEqual(json.loads((output / "tv.json").read_text())[0]["url"], group["url"])
            with closing(sqlite3.connect(output / "classified.sqlite")) as db:
                self.assertEqual(db.execute("SELECT COUNT(*) FROM stage3_members").fetchone()[0], 3)
                self.assertEqual(db.execute("SELECT COUNT(*) FROM stage3_members WHERE destination='tv'").fetchone()[0], 2)
                self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])


if __name__ == "__main__":
    unittest.main()
