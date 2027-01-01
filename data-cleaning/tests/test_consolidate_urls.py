import json
import os
from pathlib import Path
import sys
import tempfile
import unittest


ROOT = Path(__file__).parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import clean
import consolidate_urls as urls


def occurrence(ordinal, name, url, group="", logo=""):
    info = f'#EXTINF:-1 group-title="{group}" tvg-logo="{logo}",{name}\n{url}\n'
    item = clean.m3u_records(info.encode())[0]
    source = {"source": f"source-{ordinal}", "sha256": "fixture",
              "origin": f"fixture-{ordinal}", "country": "", "snapshot": None}
    return clean.record(source, item, ordinal)


class ConsolidationTests(unittest.TestCase):
    def test_normalization_preserves_identity_components(self):
        self.assertEqual(
            urls.comparison_url("HTTP://Example.COM:80/A%2fb?token=ABC#X"),
            ("http://example.com/A%2fb?token=ABC#X", ["scheme_case", "host_case", "default_port"]),
        )
        self.assertNotEqual(urls.comparison_url("https://example.test/a?x=1")[0],
                            urls.comparison_url("https://example.test/a?x=2")[0])
        self.assertNotEqual(urls.comparison_url("https://example.test/A")[0],
                            urls.comparison_url("https://example.test/a")[0])
        self.assertNotEqual(urls.comparison_url("https://example.test/a")[0],
                            urls.comparison_url("https://example.test/a?")[0])
        self.assertEqual(urls.comparison_url("http://[2001:DB8::1]:80/a")[0], "http://[2001:db8::1]/a")
        self.assertIsNone(urls.comparison_url(" https://example.test/a")[0])

    def test_url_identity_aliases_conflicts_and_conciliation(self):
        rows = [
            occurrence(0, "One", "HTTP://Example.test:80/live", "TV", "https://logo.test/a"),
            occurrence(1, "Alias", "http://example.test/live", "TV", "https://logo.test/b"),
            occurrence(2, "One", "http://example.test/live?x=2", "TV", "https://logo.test/a"),
            occurrence(3, "Other", "http://example.test/conflict", "TV"),
            occurrence(4, "Other radio", "http://example.test/conflict", "Radio"),
            occurrence(5, "Unknown", "http://example.test/unknown"),
            occurrence(6, "Missing", "", "TV"),
        ]
        groups, classified, review, structural, comparisons, stats = urls.consolidate(rows)
        self.assertEqual(len(classified), 2)
        self.assertEqual(len(review), 2)
        self.assertEqual(len(structural), 1)
        self.assertEqual(stats["appearances"], 7)
        self.assertEqual(stats["absorbed_clean_appearances"], 1)
        self.assertEqual(stats["classification_quarantine_appearances"], 3)
        self.assertEqual(stats["type_conflict_groups"], 1)
        group = next(g for g in classified if len(g["occurrence_ids"]) == 2)
        self.assertEqual({a["value"] for a in group["metadata_variants"]["name"]}, {"One", "Alias"})
        self.assertEqual({a["value"] for a in group["metadata_variants"]["logo"]},
                         {"https://logo.test/a", "https://logo.test/b"})
        self.assertIsNone(group["name"])
        self.assertIsNone(group["logo"])
        self.assertIn(group["presentation"]["name"], {"One", "Alias"})
        self.assertEqual(len(group["provenance"]), 2)
        self.assertEqual(len(comparisons), len(rows))
        self.assertEqual(len(groups), 4)

    def test_run_preserves_inputs_and_is_reproducible(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            project = root / "project"
            previous = root / "previous"
            output = root / "output"
            for directory in (project, previous, output):
                directory.mkdir(mode=0o700)
            for directory in ("cleaned", "quarantine", "analysis", "reports"):
                (previous / directory).mkdir(mode=0o700)
            copied = root / "private-source"
            copied.write_bytes(b"fixture")
            copied.chmod(0o600)
            rows = [occurrence(0, "One", "http://EXAMPLE.test:80/a", "TV"),
                    occurrence(1, "Alias", "http://example.test/a", "TV"),
                    occurrence(2, "Radio", "http://example.test/r", "Radio")]
            inputs = {
                "cleaned/records.json": rows, "quarantine/quarantine_structural.json": [],
                "analysis/inventory.json": [{"role": "playlist", "private_copy": str(copied),
                                              "sha256": clean.digest(b"fixture")}],
                "analysis/lists.json": [{}], "analysis/snapshots.json": [],
                "analysis/historical-occurrences.json": [], "analysis/reduced-references.json": [],
                "reports/alternative-addresses.json": {},
                "reports/summary.json": {"occurrences": 3, "historical_reference_records": 0,
                                         "historical_hash_only_unrecoverable": 0},
            }
            for name, value in inputs.items():
                clean.write_json(previous / name, value)
            before = (previous / "cleaned/records.json").read_bytes()
            result = urls.run(previous, output, project)
            self.assertEqual((result["tv_transmissions"], result["radio_transmissions"]), (1, 1))
            self.assertEqual(result["absorbed_clean_appearances"], 1)
            tv = (output / "categories/tv/tv.json").read_bytes()
            m3u = clean.m3u_records((output / "categories/tv/tv.m3u").read_bytes())
            self.assertEqual(len(m3u), 1)
            self.assertEqual(len(json.loads((output / "traceability/appearances.json").read_text())), 3)
            urls.run(previous, output, project)
            self.assertEqual(tv, (output / "categories/tv/tv.json").read_bytes())
            self.assertEqual(before, (previous / "cleaned/records.json").read_bytes())
            self.assertEqual(copied.read_bytes(), b"fixture")
            self.assertFalse(os.stat(output / "categories/tv/tv.json").st_mode & 0o077)

    def test_structural_occurrence_is_traced_without_entering_clean_count(self):
        good = occurrence(0, "One", "https://example.test/a", "TV")
        incomplete = occurrence(1, "", "https://example.test/a", "TV")
        groups, classified, _, structural, _, stats = urls.consolidate([good, incomplete])
        self.assertEqual(len(classified), 1)
        self.assertEqual(len(structural), 1)
        self.assertEqual(groups[0]["occurrence_count"], 2)
        self.assertEqual(groups[0]["eligible_occurrence_count"], 1)
        self.assertEqual(stats["absorbed_clean_appearances"], 0)
        self.assertIn(incomplete["trace_id"], groups[0]["occurrence_ids"])

    def test_verified_type_takes_precedence_but_conflict_is_retained(self):
        tv = occurrence(0, "TV", "https://example.test/a", "TV")
        radio = occurrence(1, "Radio", "https://example.test/a", "Radio")
        tv["classification"], tv["verification"], tv["confidence"] = "confirmed", "verified", "high"
        _, classified, review, _, _, _ = urls.consolidate([tv, radio])
        self.assertEqual(len(review), 0)
        self.assertEqual(classified[0]["type"], "tv")
        self.assertIn("type", classified[0]["conflicts"])


if __name__ == "__main__":
    unittest.main()
