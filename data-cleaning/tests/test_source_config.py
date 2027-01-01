import contextlib
import importlib.util
import io
import os
from pathlib import Path
import re
import tempfile
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[2]
CLEANING = ROOT / "data-cleaning"
SPEC = importlib.util.spec_from_file_location("source_config", CLEANING / "scripts/source_config.py")
source_config = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(source_config)


class SourceConfigTests(unittest.TestCase):
    def test_example_covers_registry_and_preserves_default_states(self):
        registry = (ROOT / "src/modules/tv/tvSources.ts").read_text(encoding="utf-8")
        entries = re.findall(
            r"\{ id: '([^']+)'.*?url: (null|'[^']*').*?enabledByDefault: (true|false).*?scope: '[^']+'",
            registry,
        )
        self.assertEqual(len(entries), len(source_config.SOURCE_VARIABLES))
        example = source_config.read_env(CLEANING / ".env.example")
        expected = set(source_config.PATH_VARIABLES) | set(source_config.AUDIT_VARIABLES.values())
        self.assertEqual({entry[0] for entry in entries}, set(source_config.SOURCE_VARIABLES))
        for source_id, _, enabled in entries:
            prefix = source_config.SOURCE_VARIABLES[source_id]
            expected.update((prefix + "_URL", prefix + "_ENABLED"))
            self.assertEqual(example[prefix + "_URL"], "")
            self.assertEqual(example[prefix + "_ENABLED"], enabled)
        self.assertEqual(set(example), expected)
        self.assertTrue(all(not example[key] for key in source_config.PATH_VARIABLES))
        self.assertTrue(all(not example[key] for key in source_config.AUDIT_VARIABLES.values()))

    def test_environment_overrides_file_and_report_hides_values(self):
        environment = {
            "SOURCE_TELECHANCHO_ENABLED": "true",
            "SOURCE_TELECHANCHO_URL": "https://example.test/secret?token=private",
            "TV_M3U_PATH": "/private/catalog.m3u",
        }
        config = source_config.load_config(CLEANING / ".env.example", environment)
        self.assertTrue(config["sources"]["telechancho"]["enabled"])
        self.assertEqual(config["sources"]["telechancho"]["url"], environment["SOURCE_TELECHANCHO_URL"])
        self.assertEqual(config["paths"]["TV_M3U_PATH"], environment["TV_M3U_PATH"])
        output = io.StringIO()
        with mock.patch.dict(os.environ, environment, clear=True), contextlib.redirect_stdout(output):
            source_config.main(["--env-file", str(CLEANING / ".env.example")])
        self.assertNotIn("private", output.getvalue())
        self.assertNotIn("example.test", output.getvalue())
        self.assertIn('"url_configured": true', output.getvalue())

    def test_invalid_or_missing_settings_fail_explicitly(self):
        example = CLEANING / ".env.example"
        with self.assertRaisesRegex(ValueError, "SOURCE_TELECHANCHO_ENABLED"):
            source_config.load_config(example, {"SOURCE_TELECHANCHO_ENABLED": "yes"})
        with self.assertRaisesRegex(ValueError, "SOURCE_TELECHANCHO_URL"):
            source_config.load_config(example, {"SOURCE_TELECHANCHO_URL": "not-a-url"})
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "config"
            path.write_text("A=one\nA=two\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "duplicada"):
                source_config.read_env(path)
            path.write_text("A=one\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Falta la variable"):
                source_config.load_config(path, {})


if __name__ == "__main__":
    unittest.main()
