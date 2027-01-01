import sys
from pathlib import Path
import unittest


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import organize_vod


def source_record(group=""):
    return {"group": group, "logo": "", "attributes": {}}


def inventory_row(kind, title, source_id="cinema", group="Seriado", url="https://example.test/a"):
    return {
        "kind": kind,
        "title": title,
        "name": title,
        "source_id": source_id,
        "group_name": group,
        "series_name": group if kind == "series" else None,
        "season": None,
        "episode": None,
        "url": url,
    }


class OrganizeVodTests(unittest.TestCase):
    def test_explicit_episode_patterns_recover_episode_number_and_season(self):
        long_number = organize_vod.classify_vod_record(
            inventory_row("series", "EP0100"), source_record())
        self.assertEqual((long_number["type"], long_number["episode_number"]),
                         ("EPISODE", 100))

        titled = organize_vod.classify_vod_record(
            inventory_row("series", "T08|EP01L Castle: The Example"), source_record())
        self.assertEqual(
            (titled["type"], titled["season_number"], titled["episode_number"]),
            ("EPISODE", 8, 1),
        )

    def test_ambiguous_series_title_remains_unknown(self):
        result = organize_vod.classify_vod_record(
            inventory_row("series", "06|g"), source_record())
        self.assertEqual(result["type"], "UNKNOWN")
        self.assertEqual(result["reason"], "series_group_without_episode_or_series_entity_identity")

    def test_linear_stream_is_not_added_to_vod(self):
        row = inventory_row(
            "other", "Nasa ISS", group="Documentários",
            url="https://example.test/live/nasa/index.m3u8")
        result = organize_vod.classify_vod_record(row, source_record("Documentários"))
        self.assertEqual(result["type"], "UNKNOWN")
        self.assertEqual(result["reason"], "possible_linear_content_excluded_from_vod")

    def test_http_status_is_not_playback_confirmation_and_guarded_url_is_not_checked(self):
        reachable = organize_vod._url_safety_result(
            "https://example.test/a",
            {"attempted": True, "http_status": 200, "redirects": [], "reason": None},
        )
        self.assertEqual(reachable["state"], "HTTP_200")
        self.assertFalse(reachable["playback_confirmed"])

        guarded = organize_vod._url_safety_result(
            "https://example.test/a?token=private",
            {"attempted": True, "http_status": 200, "redirects": [], "reason": None},
        )
        self.assertEqual(guarded["state"], "NOT_CHECKED_SAFETY")
        self.assertFalse(guarded["attempted"])

    def test_series_identity_is_scoped_to_exact_source_revision(self):
        def relation_item(appearance_id, revision):
            return {
                "appearance_id": appearance_id,
                "type": "EPISODE",
                "series_name": "Example Series",
                "season_number": 1,
                "episode_number": 1,
                "season_id": None,
                "series_id": None,
                "provenance": {"source_id": "cinema", "source_sha256": revision},
                "title": "Episode 1",
                "url": "https://example.test/shared",
            }

        items = [relation_item("a", "revision-a"), relation_item("b", "revision-b")]
        series, seasons = organize_vod._build_relationships(items)
        self.assertEqual(len(series), 2)
        self.assertEqual(len(seasons), 2)
        self.assertNotEqual(items[0]["series_id"], items[1]["series_id"])
        self.assertEqual(len({item["appearance_id"] for item in items}), 2)


if __name__ == "__main__":
    unittest.main()
