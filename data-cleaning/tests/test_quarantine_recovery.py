import json
from pathlib import Path
import sys
import unittest
from unittest import mock


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import quarantine_recovery


class QuarantineRecoveryTests(unittest.TestCase):
    def test_only_final_http_200_is_accepted_and_redirects_are_followed(self):
        url = "https://example.test/channel"
        final_200 = [{"http_status": 302}, {"http_status": 200}]
        with mock.patch.object(quarantine_recovery.recover, "fetch",
                               return_value=(final_200, url, b"", None)):
            result = quarantine_recovery.http_check(url)
        self.assertEqual(result["http_status"], 200)

        final_206 = [{"http_status": 302}, {"http_status": 206}]
        with mock.patch.object(quarantine_recovery.recover, "fetch",
                               return_value=(final_206, url, b"", None)):
            result = quarantine_recovery.http_check(url)
        self.assertEqual(result["http_status"], 206)
        self.assertNotEqual(result["http_status"], 200)

    def test_http_status_does_not_infer_tv_or_radio(self):
        group = {"url": "https://example.test/live", "technical_types_observed": []}
        row = {
            "media_type": "unclassified", "source_id": "unconfigured-source",
            "group_name": "", "attributes_json": "{}", "evidence_json": "[]",
            "url": group["url"], "name": "Unlabeled",
        }
        with mock.patch.object(quarantine_recovery, "observations_for", return_value=[
            {"http_status": 200, "type": "tv"}
        ]):
            kind, reason, _ = quarantine_recovery.infer_type(group, [row])
        self.assertIsNone(kind)
        self.assertEqual(reason, "insufficient_type_evidence")

    def test_contradictory_metadata_is_not_promoted(self):
        group = {"url": "https://example.test/live", "technical_types_observed": []}
        rows = [
            {"media_type": "unclassified", "source_id": "unconfigured-source",
             "group_name": "TV", "attributes_json": "{}", "evidence_json": "[]",
             "url": group["url"], "name": "Channel"},
            {"media_type": "unclassified", "source_id": "unconfigured-source",
             "group_name": "Radio", "attributes_json": "{}", "evidence_json": "[]",
             "url": group["url"], "name": "Channel"},
        ]
        kind, reason, _ = quarantine_recovery.infer_type(group, rows)
        self.assertIsNone(kind)
        self.assertEqual(reason, "conflicting_playlist_metadata")

    def test_recovery_entry_sets_only_the_requested_group(self):
        group = {
            "id": "q1", "url": "https://example.test/live", "type": "unclassified",
            "display": {"name": "Channel", "group": "Old group"},
            "presentation_attributes": {"group-title": "Old group", "tvg-id": "station"},
            "metadata_variants": {"name": ["Channel"], "group_name": ["Old group"]},
        }
        row = {"id": "a1"}
        entry = quarantine_recovery._recovery_entry(
            group, [row], "tv", ("playlist_metadata", "playlist_metadata", ["playlist_group_or_attributes"]),
            {"http_status": 200, "checked_at": "2027-01-01T00:00:00+00:00"})
        self.assertEqual(entry["display"]["group"], "Otros canales")
        self.assertEqual(entry["presentation_attributes"]["group-title"], "Otros canales")
        self.assertEqual(entry["quarantine_recovery"]["http_status"], 200)
        self.assertFalse(entry["quarantine_recovery"]["playback_confirmed"])
        self.assertEqual(entry["presentation_attributes"]["tvg-id"], "station")


if __name__ == "__main__":
    unittest.main()
