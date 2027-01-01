import hashlib
from contextlib import closing
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest import mock


SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))
SPEC = importlib.util.spec_from_file_location("fetch_sources", SCRIPTS / "fetch_sources.py")
fetch_sources = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(fetch_sources)


class FetchSourcesTests(unittest.TestCase):
    def test_playlist_types_are_not_confused(self):
        self.assertEqual(fetch_sources.playlist_kind(b"\xef\xbb\xbf#EXTM3U\n#EXTINF:-1,A\nhttps://x\n"), "m3u_playlist")
        self.assertEqual(fetch_sources.playlist_kind(b"#PLAYLISTV\n#EXTINF:-1,A\n"), "raiser_playlist")
        self.assertEqual(fetch_sources.playlist_kind(b"#EXTM3U\n#EXT-X-TARGETDURATION:5\n"), "hls_manifest")
        self.assertEqual(fetch_sources.playlist_kind(b"<html>not a playlist</html>"), "not_m3u")

    def test_known_public_source_paths_do_not_weaken_credential_checks(self):
        for url, _ in fetch_sources.pinned_vod_revisions().values():
            self.assertTrue(fetch_sources.safe_source_url(url))
            self.assertFalse(fetch_sources.safe_source_url(url + "?token=private"))
        self.assertTrue(fetch_sources.safe_source_url("https://example.test/Passion%20Wii"))
        self.assertFalse(fetch_sources.safe_source_url("https://example.test/Passion%20Wii/password/secret"))
        self.assertFalse(fetch_sources.safe_source_url("https://example.test/" + "a" * 40 + "/file"))

    def test_retry_after_and_progressive_backoff_are_enforced(self):
        response = mock.Mock(status=429)
        response.getheader.side_effect = lambda name, default=None: "90" if name == "Retry-After" else default
        connection = mock.Mock()
        connection.getresponse.return_value = response
        limits, strikes = {}, {}
        with mock.patch.object(fetch_sources.socket, "getaddrinfo", return_value=[(None, None, None, None, ("1.1.1.1", 80))]), \
                mock.patch.object(fetch_sources.socket, "create_connection"), \
                mock.patch.object(fetch_sources.http.client, "HTTPConnection", return_value=connection), \
                mock.patch.object(fetch_sources.time, "time", return_value=1000):
            first, body = fetch_sources.fetch("http://example.test/a", limits, strikes, {})
            second, _ = fetch_sources.fetch("http://example.test/b", limits, strikes, {})
        self.assertIsNone(body)
        self.assertEqual(first["status"], "rate_limited")
        self.assertEqual(limits["example.test"], 1090)
        self.assertEqual(second["status"], "rate_limited")
        self.assertEqual(connection.request.call_count, 1)

    def test_redirect_loop_is_not_requested_repeatedly(self):
        response = mock.Mock(status=301)
        response.getheader.side_effect = lambda name, default=None: "/a" if name == "Location" else default
        connection = mock.Mock()
        connection.getresponse.return_value = response
        with mock.patch.object(fetch_sources.socket, "getaddrinfo", return_value=[(None, None, None, None, ("1.1.1.1", 80))]), \
                mock.patch.object(fetch_sources.socket, "create_connection"), \
                mock.patch.object(fetch_sources.http.client, "HTTPConnection", return_value=connection):
            result, body = fetch_sources.fetch("http://example.test/a", {}, {}, {})
        self.assertEqual(result["status"], "redirect_loop")
        self.assertIsNone(body)
        self.assertEqual(connection.request.call_count, 1)

    def test_downloads_are_saved_and_successes_are_not_repeated(self):
        config = {
            "sources": {
                "first": {"url": "https://example.test/a", "enabled": True},
                "second": {"url": "https://example.test/b", "enabled": False},
                "manual": {"url": "", "enabled": True},
            },
            "audit": {"homepage": "https://example.test/"},
            "paths": {"SOURCE_ORIGINAL_LOCAL_PATH": "", "SOURCE_ORIGINAL_BACKUP_PATH": ""},
        }
        playlist = b"#EXTM3U\n#EXTINF:-1,A\nhttps://example.test/stream\n"
        responses = [({"status": "downloaded", "http_status": 200}, playlist),
                     ({"status": "http_error", "http_status": 404}, None),
                     ({"status": "downloaded", "http_status": 200}, b"<html>")]
        with tempfile.TemporaryDirectory() as temp:
            with mock.patch.object(fetch_sources, "fetch", side_effect=responses) as network:
                manifest = fetch_sources.run(config, Path(temp), None, True)
                self.assertEqual(network.call_count, 3)
            self.assertEqual(manifest["sources"]["first"]["status"], "downloaded")
            self.assertEqual(manifest["sources"]["second"]["status"], "http_error")
            self.assertEqual(manifest["sources"]["homepage"]["status"], "non_playlist")
            self.assertEqual(manifest["sources"]["manual"]["status"], "not_configured")
            self.assertEqual((Path(temp) / manifest["sources"]["first"]["file"]).read_bytes(), playlist)
            with mock.patch.object(fetch_sources, "fetch") as network:
                fetch_sources.run(config, Path(temp), None, True)
                network.assert_not_called()
            path = Path(temp) / manifest["sources"]["first"]["file"]
            path.write_bytes(b"tampered")
            with self.assertRaisesRegex(ValueError, "alterada"):
                fetch_sources.run(config, Path(temp), None, True)

    def test_historical_copy_and_capture_are_hash_verified(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            dbpath = root / "snapshot.sqlite"
            body = b"#EXTM3U\n#EXTINF:-1,A\nhttps://example.test/a\n"
            digest = hashlib.sha256(body).hexdigest()
            with closing(sqlite3.connect(dbpath)) as db:
                db.execute("CREATE TABLE sources (id TEXT)")
                for table in ("snapshots", "snapshot_attempts"):
                    db.execute(f"CREATE TABLE {table} (source_id TEXT, checked_at TEXT, outcome TEXT, content_hash TEXT, body BLOB)")
                db.execute("INSERT INTO snapshots VALUES (?, ?, ?, ?, ?)", ("station", "2027-01-01", "valid", digest, body))
                db.commit()
            os.chmod(dbpath, 0o600)
            inventory = root / "inventory.json"
            inventory.write_text(json.dumps([{"private_copy": str(dbpath), "path": "/original",
                                             "sha256": hashlib.sha256(dbpath.read_bytes()).hexdigest(),
                                             "role": "sqlite"}]))
            os.chmod(inventory, 0o600)
            output = root / "output"
            output.mkdir(mode=0o700)
            manifest = {}
            fetch_sources.copy_history(inventory, output, manifest, output / "manifest.json")
            self.assertEqual(len(manifest["historical_copies"]), 1)
            capture = manifest["historical_captures"][0]
            self.assertTrue(capture["hash_valid"])
            self.assertEqual((output / capture["file"]).read_bytes(), body)
            dbpath.write_bytes(b"modified")
            with self.assertRaisesRegex(ValueError, "Huella incorrecta"):
                fetch_sources.copy_history(inventory, output, manifest, output / "manifest.json")

    def test_explicit_retry_preserves_prior_failure(self):
        config = {
            "sources": {"station": {"url": "https://example.test/a", "enabled": True}},
            "audit": {},
            "paths": {"SOURCE_ORIGINAL_LOCAL_PATH": "", "SOURCE_ORIGINAL_BACKUP_PATH": ""},
        }
        with tempfile.TemporaryDirectory() as temp:
            with mock.patch.object(fetch_sources, "fetch", return_value=({"status": "http_error", "http_status": 404}, None)):
                fetch_sources.run(config, Path(temp), None, True)
            body = b"#EXTM3U\n#EXTINF:-1,A\nhttps://example.test/a\n"
            with mock.patch.object(fetch_sources, "fetch", return_value=({"status": "downloaded"}, body)):
                result = fetch_sources.run(config, Path(temp), None, True, retry_failed=True)
            self.assertEqual(result["source_attempts"]["station"][0]["http_status"], 404)
            self.assertEqual(result["sources"]["station"]["extinf_count"], 1)

    def test_rejects_non_private_output(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "public"
            path.mkdir(mode=0o755)
            with self.assertRaisesRegex(ValueError, "privado"):
                fetch_sources.private_directory(path)


if __name__ == "__main__":
    unittest.main()
