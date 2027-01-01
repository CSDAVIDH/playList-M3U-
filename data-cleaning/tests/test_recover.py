import copy
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import time
import unittest
from unittest.mock import MagicMock, patch

ROOT = Path(__file__).parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import clean
import inventory_outputs
import recover


class RecoveryTests(unittest.TestCase):
    def create_previous_inputs(self, previous):
        (previous / "analysis").mkdir(mode=0o700)
        (previous / "traceability").mkdir(mode=0o700)
        for name in ("historical-occurrences.json", "source_inventory.json", "source_lists.json",
                     "snapshots.json", "input_hashes.json", "reduced-references.json"):
            clean.write_json(previous / "analysis" / name, [])
        clean.write_json(previous / "traceability/alternative-addresses.json", {"possible": []})

    def test_sensitive_destinations_are_never_requested(self):
        examples = [
            "https://example.test/a?token=secret",
            "https://user:secret@example.test/a",
            "https://example.test/live/user/pass/a",
            "https://example.test/%6cive/user/pass/a",
            "https://example.test/" + "a" * 40,
            "https://token.example.test/a",
        ]
        with patch.object(recover, "fetch", side_effect=AssertionError("network requested")):
            for url in examples:
                result = recover.probe(url)
                self.assertEqual(result["method"], "local_only")
                self.assertNotIn(url, json.dumps(result))

    def test_missing_name_alone_does_not_make_url_structurally_invalid(self):
        nameless = {"url": "https://example.test/a", "quarantine_reasons": ["nombre_vacio"],
                    "changes": [], "evidence": []}
        malformed = {"url": "https://example.test/b",
                     "quarantine_reasons": ["nombre_vacio", "estructura_m3u_incorrecta"],
                     "changes": [], "evidence": []}
        recover.retain_nameless_sources([nameless, malformed])
        self.assertEqual(nameless["quarantine_reasons"], [])
        self.assertIn("estructura_m3u_incorrecta", malformed["quarantine_reasons"])

    def test_retry_after_is_respected_for_seconds_and_dates(self):
        self.assertEqual(recover.retry_after_seconds("900"), 900)
        self.assertGreater(recover.retry_after_seconds("Fri, 01 Jan 2100 00:00:00 GMT"), 300)
        self.assertEqual(recover.retry_after_seconds("not-a-date"), 60)

    def test_progressive_backoff_and_retry_after(self):
        with patch.dict(recover.HOST_STRIKES, {}, clear=True), patch.dict(
                recover.LAST_HOST_REQUEST, {}, clear=True), patch.object(recover.time, "time", return_value=1000):
            first = recover.update_host_backoff("host", 429, "1")
            second = recover.update_host_backoff("host", 429, "1")
            third = recover.update_host_backoff("host", 503, "900")
            reset = recover.update_host_backoff("host", 200, "")
        self.assertEqual(first["retry_after_until"], 1060)
        self.assertEqual(second["retry_after_until"], 1120)
        self.assertEqual(third["retry_after_until"], 1900)
        self.assertEqual(reset["backoff_strikes"], 0)

    def test_backoff_is_restored_from_private_state(self):
        with tempfile.TemporaryDirectory() as temp, patch.dict(recover.HOST_STRIKES, {}, clear=True), patch.dict(
                recover.LAST_HOST_REQUEST, {}, clear=True):
            root = Path(temp)
            with closing(recover.open_state(root, "first")) as db:
                db.execute("INSERT INTO host_cooldowns VALUES (?, ?, ?)", ("host", time.time() + 120, 3))
                db.commit()
            with closing(recover.open_state(root, "first")):
                self.assertEqual(recover.HOST_STRIKES["host"], 3)
                self.assertGreater(recover.LAST_HOST_REQUEST["host"], time.monotonic())

    def test_manifest_declared_video_and_audio_only(self):
        hls = b'#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=200,CODECS="avc1.42e01e,mp4a.40.2"\nstream.m3u8\n'
        dash = b'<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><Period><AdaptationSet contentType="video"/></Period></MPD>'
        audio = b'#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=200,CODECS="mp4a.40.2"\nstream.m3u8\n'
        self.assertEqual(recover.manifest_video_evidence(hls), "hls_master_declares_video_codec")
        self.assertEqual(recover.manifest_video_evidence(dash), "dash_manifest_declares_video_representation")
        self.assertIsNone(recover.manifest_video_evidence(audio))

    def test_manifest_review_preserves_existing_result(self):
        old = {"format": "hls", "type": None, "analysis_version": 3, "availability": "available"}
        group = {"id": "test", "url": "https://example.test/a"}
        review = {"type": "tv", "reason": "hls_master_declares_video_codec"}
        with tempfile.TemporaryDirectory() as temp, closing(recover.open_state(Path(temp), "first")) as db:
            db.execute("INSERT INTO checks VALUES (?, ?)", ("test", json.dumps(old)))
            db.commit()
            with patch.object(recover, "probe", side_effect=AssertionError("old result repeated")), patch.object(
                    recover, "probe_manifest", return_value=review) as check:
                recover.process([group], db, 1)
                recover.process([group], db, 1)
            self.assertEqual(check.call_count, 1)
            self.assertEqual(json.loads(db.execute("SELECT result FROM checks").fetchone()[0]), old)
            self.assertEqual(json.loads(db.execute("SELECT result FROM manifest_reviews").fetchone()[0]), review)

    def test_rate_limit_retry_is_saved_once_without_losing_original(self):
        limited = {"type": None, "redirects": [{"http_status": 429}], "availability": "not_verifiable"}
        recovered = {"type": "tv", "redirects": [{"http_status": 206}], "availability": "available"}
        group = {"id": "test", "url": "https://example.test/a"}
        with tempfile.TemporaryDirectory() as temp, closing(recover.open_state(Path(temp), "first")) as db:
            db.execute("INSERT INTO checks VALUES (?, ?)", ("test", json.dumps(limited)))
            db.commit()
            with patch.object(recover, "probe", return_value=recovered) as check:
                recover.process([group], db, 1)
                recover.process([group], db, 1)
            self.assertEqual(check.call_count, 1)
            self.assertEqual(json.loads(db.execute("SELECT result FROM checks").fetchone()[0]), limited)
            self.assertEqual(json.loads(db.execute("SELECT result FROM rate_limit_retries").fetchone()[0]), recovered)

    def test_redirect_to_sensitive_url_is_not_requested(self):
        response = MagicMock(status=302)
        response.getheader.side_effect = lambda name, default=None: (
            "https://example.test/a?token=secret" if name == "Location" else default)
        connection = MagicMock()
        connection.getresponse.return_value = response
        addresses = [(2, 1, 6, "", ("8.8.8.8", 80))]
        with patch.object(recover, "wait_for_host"), patch.object(
                recover.socket, "getaddrinfo", return_value=addresses), patch.object(
                recover.socket, "create_connection"), patch.object(
                recover.http.client, "HTTPConnection", return_value=connection):
            chain, final, _, error = recover.fetch("http://example.test/a")
        self.assertEqual(error, "sensitive_or_invalid_destination_not_attempted")
        self.assertIsNone(final)
        self.assertEqual(len(chain), 1)
        self.assertIn("redirect_target_id", chain[0])
        self.assertNotIn("redirect_target_url", chain[0])
        self.assertNotIn("secret", json.dumps(chain))
        connection.request.assert_called_once()

    def test_non_public_dns_answer_is_not_connected(self):
        addresses = [(2, 1, 6, "", ("127.0.0.1", 80))]
        with patch.object(recover, "wait_for_host"), patch.object(
                recover.socket, "getaddrinfo", return_value=addresses), patch.object(
                recover.socket, "create_connection") as connect:
            _, _, _, error = recover.fetch("http://example.test/a")
        self.assertEqual(error, "non_public_destination")
        connect.assert_not_called()

    def test_video_sample_confirms_type_but_not_playback(self):
        response = ([{"url_id": "id", "http_status": 206, "content_type": "video/mp2t"}],
                    "https://example.test/a", b"sample", None)
        with patch.object(recover, "fetch", return_value=response), patch.object(
                recover, "identify_tracks", return_value=([{"codec_type": "video"}], "mpegts", None)):
            result = recover.probe("https://example.test/a")
        self.assertEqual(result["availability"], "available")
        self.assertEqual(result["type"], "tv")
        self.assertEqual(result["technical_playback"], "not_confirmed")

    def test_http_success_without_tracks_is_not_classified(self):
        response = ([{"url_id": "id", "http_status": 200, "content_type": "text/html"}],
                    "https://example.test/a", b"not media", None)
        with patch.object(recover, "fetch", return_value=response), patch.object(
                recover, "identify_tracks", return_value=([], None, "no_tracks_identified")):
            result = recover.probe("https://example.test/a")
        self.assertEqual(result["availability"], "available")
        self.assertIsNone(result["type"])

    def test_album_art_is_not_a_television_track(self):
        response = ([{"url_id": "id", "http_status": 200, "content_type": "audio/mpeg"}],
                    "https://example.test/a", b"sample", None)
        streams = [{"codec_type": "audio"},
                   {"codec_type": "video", "disposition": {"attached_pic": 1}}]
        with patch.object(recover, "fetch", return_value=response), patch.object(
                recover, "identify_tracks", return_value=(streams, "mp3", None)):
            result = recover.probe("https://example.test/a")
        self.assertEqual(result["type"], "radio")

    def test_still_image_is_not_a_television_stream(self):
        response = ([{"url_id": "id", "http_status": 200, "content_type": "application/octet-stream"}],
                    "https://example.test/a", b"sample", None)
        with patch.object(recover, "fetch", return_value=response), patch.object(
                recover, "identify_tracks", return_value=([{"codec_type": "video"}], "jpeg_pipe", None)):
            result = recover.probe("https://example.test/a")
        self.assertIsNone(result["type"])

    def test_protected_manifest_is_not_followed(self):
        response = ([{"url_id": "id", "http_status": 200, "content_type": "application/x-mpegurl"}],
                    "https://example.test/a", b'#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"\nseg.ts\n', None)
        with patch.object(recover, "fetch", return_value=response) as fetch:
            result = recover.probe("https://example.test/a")
        self.assertEqual(fetch.call_count, 1)
        self.assertEqual(result["reason"], "protected_manifest_not_followed")
        self.assertIsNone(result["type"])

    def test_resume_keeps_existing_result(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            group = {"id": "test", "url": "https://example.test/a"}
            with closing(recover.open_state(root, "first")) as db:
                db.execute("INSERT INTO checks VALUES (?, ?)", ("test", '{"method":"saved"}'))
                db.commit()
                with patch.object(recover, "probe", side_effect=AssertionError("repeated")):
                    self.assertEqual(recover.process([group], db, 1), 1)
                self.assertEqual(db.execute("SELECT result FROM checks").fetchone()[0], '{"method":"saved"}')
            self.assertFalse(os.stat(root / "checks.sqlite").st_mode & 0o077)
            with self.assertRaises(ValueError):
                recover.open_state(root, "changed")

    def test_old_video_results_are_preserved_and_retested(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            with closing(recover.open_state(root, "first")) as db:
                db.execute("INSERT INTO checks VALUES (?, ?)", ("test", '{"type":"tv"}'))
                db.commit()
            with closing(recover.open_state(root, "first")) as db:
                self.assertEqual(db.execute("SELECT count(*) FROM checks").fetchone()[0], 0)
                self.assertEqual(db.execute("SELECT count(*) FROM superseded_checks").fetchone()[0], 1)

    def test_normalized_hash_candidates_do_not_invent_original_urls(self):
        url = "https://example.test/a"
        value = clean.digest(url.encode())
        with tempfile.TemporaryDirectory() as temp:
            source = Path(temp) / "copy"
            source.write_bytes((url + "\n").encode())
            source.chmod(0o600)
            rows = [{"trace_id": str(i), "url": "", "quarantine_reasons":
                     ["url_vacia_o_invalida", "url_historica_solo_hash"], "changes": [], "evidence": []}
                    for i in range(2)]
            history = [{"url_hash": value, "unrecoverable_trace_id": str(i)} for i in range(2)]
            result = recover.search_hashes(rows, history, [{
                "role": "copy", "private_copy": str(source), "sha256": clean.digest(source.read_bytes())}])
            self.assertEqual(result["candidate_hash_matches"], 2)
            self.assertTrue(all(row["url"] == "" for row in rows))
            self.assertTrue(all(row["quarantine_reasons"] for row in rows))
            self.assertTrue(all(row["evidence"][0]["candidates"][0]["url"] == url for row in rows))

    def test_hash_search_extracts_escaped_json_and_sqlite_values(self):
        url = "https://example.test/a"
        value = clean.digest(url.encode())
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source_json = root / "copy.json"
            source_json.write_text(json.dumps({"stream": url}).replace("/", r"\/"))
            source_json.chmod(0o600)
            source_db = root / "copy.sqlite"
            with closing(sqlite3.connect(source_db)) as db:
                db.execute("CREATE TABLE sources (value TEXT)")
                db.execute("INSERT INTO sources VALUES (?)", (json.dumps({"stream": url}).replace("/", r"\/"),))
                db.commit()
            source_db.chmod(0o600)
            row = {"trace_id": "id", "url": "", "quarantine_reasons": ["url_historica_solo_hash"],
                   "changes": [], "evidence": []}
            inventory = [{"role": role, "private_copy": str(path), "sha256": clean.digest(path.read_bytes())}
                         for role, path in (("other_json", source_json), ("sqlite", source_db))]
            result = recover.search_hashes([row], [{"url_hash": value, "unrecoverable_trace_id": "id"}], inventory)
            self.assertEqual(result["candidate_hash_matches"], 1)
            self.assertEqual(result["structured_json_files_searched"], 1)
            self.assertEqual(result["structured_sqlite_files_searched"], 1)
            self.assertEqual(set(row["evidence"][0]["candidates"][0]["verified_copies"]),
                             {str(source_json), str(source_db)})

    def test_export_reconciles_and_is_reproducible(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            previous, output = root / "previous", root / "output"
            previous.mkdir(mode=0o700)
            output.mkdir(mode=0o700)
            self.create_previous_inputs(previous)
            clean.write_json(previous / "analysis/reduced-references.json", [{
                "sha256": "ref", "paths": ["private-copy"], "records": [
                    {"streamUrl": "https://example.test/a",
                     "streamAlternatives": [{"url": "https://example.test/b"}]}]}])
            rows = []
            for ordinal, url in enumerate(("https://example.test/a", "https://example.test/b",
                                           "https://example.test/b")):
                item = clean.m3u_records(f"#EXTINF:-1,Name\n{url}\n".encode())[0]
                source = {"source": str(ordinal), "sha256": "fixture",
                          "origin": str(ordinal), "country": "", "snapshot": None}
                rows.append(clean.record(source, item, ordinal))
            key = clean.digest("https://example.test/a".encode())
            checks = {key: {"type": "tv", "reason": "video_track_in_bounded_media_sample",
                            "availability": "available", "method": "bounded_http_get"}}
            original_rows = copy.deepcopy(rows)
            recovery = {"verified_copies_searched": 0, "original_urls_proven": 0}
            result = recover.export(rows, checks, [], recovery, previous, output)
            self.assertEqual(result["appearances"], 3)
            self.assertEqual(result["tv_transmissions"], 1)
            self.assertEqual(result["classification_quarantine_appearances"], 2)
            self.assertEqual(result["inventory"]["exact_repeated_appearances"], 2)
            self.assertEqual(result["inventory"]["exact_repeated_appearance_url_links"], 3)
            before = (output / "categories/tv/tv.json").read_bytes()
            recover.export(original_rows, checks, [], recovery, previous, output)
            self.assertEqual(before, (output / "categories/tv/tv.json").read_bytes())
            self.assertEqual(len(clean.m3u_records((output / "categories/tv/tv.m3u").read_bytes())), 1)
            self.assertEqual(len(json.loads((output / "traceability/appearances.json").read_text())), 3)
            self.assertEqual(json.loads((output / "traceability/alternative-addresses.json").read_text()),
                             {"possible": []})
            recover.verify_output(output, result)

    def test_confirmed_nameless_source_is_exported_without_inventing_a_name(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            previous, output = root / "previous", root / "output"
            previous.mkdir(mode=0o700)
            output.mkdir(mode=0o700)
            self.create_previous_inputs(previous)
            item = clean.m3u_records(b"#EXTINF:-1,\nhttps://example.test/a\n")[0]
            row = clean.record({"source": "a", "sha256": "fixture", "origin": "a",
                                "country": "", "snapshot": None}, item, 0)
            recover.retain_nameless_sources([row])
            key = clean.digest(b"https://example.test/a")
            check = {"type": "tv", "reason": "video_track_in_bounded_media_sample",
                     "availability": "available", "method": "bounded_http_get"}
            stats = recover.export([row], {key: check}, [],
                                   {"verified_copies_searched": 0, "original_urls_proven": 0}, previous, output)
            tv = json.loads((output / "categories/tv/tv.json").read_text())
            self.assertEqual(stats["tv_transmissions"], 1)
            self.assertEqual(tv[0]["presentation"]["name"], "")
            recover.verify_output(output, stats)

    def test_invalid_original_url_has_a_documented_observation(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            previous, output = root / "previous", root / "output"
            previous.mkdir(mode=0o700)
            output.mkdir(mode=0o700)
            self.create_previous_inputs(previous)
            item = clean.m3u_records(b"#EXTINF:-1,Name\nnot-a-url\n")[0]
            row = clean.record({"source": "a", "sha256": "fixture", "origin": "a",
                                "country": "", "snapshot": None}, item, 0)
            stats = recover.export([row], {}, [], {"verified_copies_searched": 0, "original_urls_proven": 0},
                                   previous, output)
            observations = json.loads((output / "analysis/http_observations.json").read_text())
            self.assertEqual(observations[0]["reason"], "invalid_url_structure")
            recover.verify_output(output, stats)

    def test_inventory_preserves_reference_alternatives_without_classifying_them(self):
        source = [{"trace_id": "original", "url": "https://example.test/a"}]
        references = inventory_outputs.reference_appearances([{
            "sha256": "fixture", "paths": ["private-copy"], "records": [
                {"name": "Alias", "streamUrl": "https://example.test/a",
                 "streamAlternatives": [{"url": "https://example.test/b", "sourceIds": ["x"]}]}
            ]}])
        urls, normalized = inventory_outputs.url_index(
            source, references, {"https://example.test/a": "canonical"})
        self.assertEqual(len(urls), 2)
        main = next(item for item in urls if item["url"].endswith("/a"))
        alternative = next(item for item in urls if item["url"].endswith("/b"))
        self.assertEqual(len(main["occurrence_ids"]), 2)
        self.assertEqual(main["canonical_transmission_id"], "canonical")
        self.assertIsNone(alternative["canonical_transmission_id"])
        self.assertEqual(references[0]["type"], "unclassified")
        self.assertEqual(len(normalized), 2)

    def test_inventory_checks_original_integrity_without_modifying_it(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "original"
            path.write_bytes(b"fixture")
            item = {"path": str(path), "sha256": clean.digest(b"fixture")}
            self.assertEqual(inventory_outputs.original_integrity(item), "unchanged")
            item["sha256"] = clean.digest(b"different")
            self.assertEqual(inventory_outputs.original_integrity(item), "changed")
            self.assertEqual(path.read_bytes(), b"fixture")

    def test_http_statuses_do_not_claim_playback_or_permanent_failure(self):
        self.assertEqual(inventory_outputs.interpret_status(200), "successful_response_not_playback_confirmation")
        self.assertEqual(inventory_outputs.interpret_status(404), "not_found_or_gone")
        self.assertEqual(inventory_outputs.interpret_status(429), "rate_limited")
        self.assertEqual(inventory_outputs.interpret_status(503), "server_error")


if __name__ == "__main__":
    unittest.main()
