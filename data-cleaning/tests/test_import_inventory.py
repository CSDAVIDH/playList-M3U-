import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import clean
import import_inventory


class ImportInventoryTests(unittest.TestCase):
    def test_import_command_preserves_scopes_duplicates_and_historical_records(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            project = root / "project"
            source = root / "source"
            output = root / "output"
            for path in (project, source, output):
                path.mkdir(mode=0o700)
            manifest = source / "manifest.json"
            manifest.write_text("{}")
            manifest.chmod(0o600)
            live = (b'#EXTM3U\n#EXTINF:-1 group-title="Radio",A\nhttps://example.test/a\n'
                    b'#EXTINF:-1,B\nhttps://example.test/a\n#EXTINF:-1,Missing\n')
            vod = (b'#EXTM3U\n#EXTINF:-1 group-title="Canais",Film Channel\nhttps://example.test/tv\n'
                   b'#EXTINF:-1 group-title="Filmes",Film\nhttps://example.test/film\n'
                   b'#EXTINF:-1 group-title="Seriado" pltv-subgroup="Series",S02E03\nhttps://example.test/ep\n')
            inputs = []
            for name, body, scope in (("live", live, "live"), ("cinema", vod, "vod")):
                path = source / f"{name}.m3u"
                path.write_bytes(body)
                path.chmod(0o600)
                inputs.append({"source_id": name, "sha256": hashlib.sha256(body).hexdigest(),
                               "scope": scope, "format": "m3u_playlist", "bytes": len(body),
                               "files": [path.name], "provenance": [{"kind": "test"}]})
            archive = source / "history.sqlite"
            with contextlib.closing(sqlite3.connect(archive)) as db:
                db.execute("CREATE TABLE occurrences (source_id TEXT, ordinal INTEGER, url_hash TEXT, name TEXT)")
                db.execute("INSERT INTO occurrences VALUES ('live',0,'hash','A')")
                db.execute("CREATE TABLE entries (source_id TEXT, ordinal INTEGER, url_hash TEXT, original_url TEXT)")
                db.execute("INSERT INTO entries VALUES ('live',0,'hash','https://example.test/a')")
                db.commit()
            archive.chmod(0o600)
            archived = {"file": archive.name, "sha256": hashlib.sha256(archive.read_bytes()).hexdigest(),
                        "bytes": archive.stat().st_size, "role": "sqlite", "index": 1}
            plan = {"capture_manifest_sha256": hashlib.sha256(manifest.read_bytes()).hexdigest(),
                    "playlist_inputs": inputs, "archived_files": [archived], "historical_copies": [archived],
                    "sources": {"live": {"disposition": "downloaded"}, "cinema": {"disposition": "downloaded"}}}
            plan_path = source / "import-plan.json"
            plan_path.write_text(json.dumps(plan))
            plan_path.chmod(0o600)
            with contextlib.redirect_stdout(io.StringIO()):
                clean.main(["import", "--project", str(project), "--sources", str(source), "--output", str(output)])
            with contextlib.closing(sqlite3.connect(output / "inventory.sqlite")) as db:
                self.assertEqual(db.execute("SELECT COUNT(*) FROM appearances").fetchone()[0], 6)
                self.assertEqual(db.execute("SELECT media_scope,media_type FROM appearances WHERE name='Film'").fetchone(),
                                 ("vod", "vod"))
                self.assertEqual(db.execute("SELECT media_scope,media_type FROM appearances WHERE name='Film Channel'").fetchone(),
                                 ("live", "tv"))
                self.assertEqual(db.execute("SELECT kind,series_name,season,episode FROM vod_details WHERE title='S02E03'").fetchone(),
                                 ("episode", "Series", 2, 3))
                self.assertEqual(db.execute("SELECT line_number FROM appearances WHERE name='Missing'").fetchone()[0], 6)
                self.assertEqual(db.execute("SELECT occurrence_count FROM exact_urls WHERE url=?", ("https://example.test/a",)).fetchone()[0], 2)
                self.assertEqual(db.execute("SELECT COUNT(*) FROM historical_records").fetchone()[0], 2)
                self.assertEqual(db.execute("SELECT COUNT(*) FROM historical_hash_candidates").fetchone()[0], 1)
                self.assertEqual(db.execute("SELECT COUNT(*) FROM appearance_historical_links").fetchone()[0], 2)
                self.assertEqual(db.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            self.assertEqual(os.stat(output / "inventory.sqlite").st_mode & 0o077, 0)
            with self.assertRaisesRegex(ValueError, "ya existe"):
                import_inventory.build(source, output, project)

    def test_stale_plan_is_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source, output, project = (root / name for name in ("source", "output", "project"))
            for path in (source, output, project):
                path.mkdir(mode=0o700)
            (source / "manifest.json").write_text("{}")
            (source / "import-plan.json").write_text(json.dumps({"capture_manifest_sha256": "incorrect"}))
            with self.assertRaisesRegex(ValueError, "desactualizado"):
                import_inventory.build(source, output, project)
            self.assertFalse((output / "inventory.sqlite").exists())


if __name__ == "__main__":
    unittest.main()
