import sys
from pathlib import Path
import unittest


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import quarantine_revision


class QuarantineRevisionTests(unittest.TestCase):
    def row(self, *, name="Canal", group="General", scope="live", identifier="channel.id"):
        return {
            "id": "appearance", "source_id": "international", "source_sha256": "revision",
            "source_scope": scope, "media_scope": scope, "media_type": "unclassified",
            "group_name": group, "name": name, "identifier": identifier,
            "logo": "", "country": "", "language": "", "attributes_json": "{}",
            "evidence_json": "[]", "url": "https://example.test/stream",
            "ordinal": 1, "line_number": 2,
        }

    def group(self, url="https://example.test/stream"):
        return {"id": "group", "url": url, "technical_types_observed": [],
                "historical_observations": [], "display": {"name": "Canal"}}

    def response(self, status=200, mime="application/vnd.apple.mpegurl"):
        return {"http_status": status, "redirects": [{"http_status": status, "content_type": mime}]}

    def test_explicit_channel_name_and_live_resolution_metadata_support_tv(self):
        kind, reason, evidence = quarantine_revision.infer_saved_type(
            self.group(), [self.row(name="Canal Deportivo (1080p)")], self.response())
        self.assertEqual(kind, "tv")
        self.assertEqual(reason, "combined_playlist_and_resource_evidence")
        self.assertIn("resolution_or_hd_label", evidence)
        self.assertIn("source_scope_live", evidence)

    def test_explicit_radio_name_and_audio_mime_support_radio(self):
        kind, _, evidence = quarantine_revision.infer_saved_type(
            self.group(), [self.row(name="Radio Comunitaria")], self.response(mime="audio/mpeg"))
        self.assertEqual(kind, "radio")
        self.assertIn("explicit_radio_name_or_group", evidence)

    def test_http_status_alone_does_not_infer_type(self):
        kind, reason, _ = quarantine_revision.infer_saved_type(
            self.group(), [self.row()], self.response())
        self.assertIsNone(kind)
        self.assertEqual(reason, "insufficient_type_evidence")

    def test_html_200_is_not_reported_as_a_transmission_type(self):
        result = quarantine_revision._resource_kind("text/html")
        self.assertEqual(result, "html_document")

    def test_blocked_query_values_are_redacted(self):
        masked = quarantine_revision._mask_url(
            "https://example.test/live/path?token=private-value")
        self.assertNotIn("private-value", masked)
        self.assertIn("REDACTED", masked)
        self.assertEqual(quarantine_revision.safety_reasons(
            "https://example.test/live/path?token=private-value"),
            ["query_parameters_present", "sensitive_live_route"])

    def test_206_is_reported_as_partial_content_not_failure(self):
        group = self.group()
        result = {"http_status": 206, "redirects": [{
            "http_status": 206, "content_type": "application/vnd.apple.mpegurl",
            "content_range": "bytes 0-24/25", "sample_bytes": 25,
        }]}
        group["historical_observations"] = [{
            "format": "hls", "reason": "manifest_without_usable_media_reference",
            "streams": [],
        }]
        assessment = quarantine_revision._hls_206_state(group, result)
        self.assertEqual(assessment["resource_assessment"],
                         "complete_hls_manifest_recognized_segments_not_confirmed")
        self.assertFalse(assessment["playback_confirmed"])


if __name__ == "__main__":
    unittest.main()
