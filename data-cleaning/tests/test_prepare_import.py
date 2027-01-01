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


SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))
SPEC = importlib.util.spec_from_file_location("prepare_import", SCRIPTS / "prepare_import.py")
prepare_import = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(prepare_import)


class PrepareImportTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.body = b"#EXTM3U\n#EXTINF:-1,A\nhttps://example.test/a\n"
        self.body_hash = hashlib.sha256(self.body).hexdigest()

        def file_record(name, body):
            path = self.root / name
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            path.write_bytes(body)
            path.chmod(0o600)
            return {"file": name, "bytes": len(body), "sha256": hashlib.sha256(body).hexdigest()}

        self.file_record = file_record
        remote = file_record("remote/a.m3u", self.body)
        local_original = file_record("local/original.m3u", self.body)
        local_backup = file_record("local/backup.m3u", self.body)
        capture = file_record("historical-captures/a.m3u", self.body)
        bad = file_record("historical-captures/error.bin", b"error")
        db_path = self.root / "historical-copies/source.sqlite"
        db_path.parent.mkdir(mode=0o700)
        with closing(sqlite3.connect(db_path)) as db:
            db.execute("CREATE TABLE sources (id TEXT)")
            for table in ("snapshots", "snapshot_attempts"):
                db.execute(f"CREATE TABLE {table} (source_id TEXT, checked_at TEXT, outcome TEXT, content_hash TEXT, body BLOB)")
            db.execute("INSERT INTO snapshots VALUES (?, ?, ?, ?, ?)",
                       ("manual", "2027-01-01", "manual_reference", self.body_hash, self.body))
            db.execute("INSERT INTO snapshot_attempts VALUES (?, ?, ?, ?, ?)",
                       ("manual", "2027-01-02", "valid", self.body_hash, self.body))
            db.execute("INSERT INTO snapshots VALUES (?, ?, ?, ?, ?)",
                       ("one", "2027-01-03", "http_error", bad["sha256"], b"error"))
            db.commit()
        db_path.chmod(0o600)
        db = {"file": "historical-copies/source.sqlite", "bytes": db_path.stat().st_size,
              "sha256": prepare_import.digest_file(db_path), "index": 1,
              "role": "sqlite", "original_path": "/original/source.sqlite"}
        url = "https://example.test/list.m3u"
        self.config = {
            "sources": {"one": {"url": url, "enabled": True}, "manual": {"url": "", "enabled": True}},
            "audit": {},
            "paths": {"SOURCE_ORIGINAL_LOCAL_PATH": str(self.root / local_original["file"]),
                      "SOURCE_ORIGINAL_BACKUP_PATH": str(self.root / local_backup["file"])},
        }
        self.scopes = {"one": "live", "manual": "live"}
        inventory_dir = tempfile.TemporaryDirectory()
        self.addCleanup(inventory_dir.cleanup)
        self.inventory = Path(inventory_dir.name) / "inventory.json"
        self.inventory.write_text(json.dumps([{"sha256": db["sha256"], "size": db["bytes"],
                                               "path": db["original_path"], "role": db["role"]}]))
        self.inventory.chmod(0o600)
        self.manifest = {
            "historical_inventory_sha256": prepare_import.digest_file(self.inventory),
            "sources": {
                "one": {**remote, "status": "downloaded", "kind": "m3u_playlist",
                        "url_sha256": hashlib.sha256(url.encode()).hexdigest()},
                "manual": {"status": "not_configured", "url_sha256": None},
            },
            "local": {
                "SOURCE_ORIGINAL_LOCAL_PATH": {**local_original, "status": "copied", "kind": "m3u_playlist"},
                "SOURCE_ORIGINAL_BACKUP_PATH": {**local_backup, "status": "copied", "kind": "m3u_playlist"},
            },
            "historical_copies": [db],
            "historical_captures": [
                {**capture, "source": "manual", "kind": "m3u_playlist", "outcome": "manual_reference",
                 "expected_sha256": self.body_hash, "hash_valid": True, "copy_index": 1,
                 "table": "snapshots", "checked_at": "2027-01-01"},
                {**capture, "source": "manual", "kind": "m3u_playlist", "outcome": "valid",
                 "expected_sha256": self.body_hash, "hash_valid": True, "copy_index": 1,
                 "table": "snapshot_attempts", "checked_at": "2027-01-02"},
                {**bad, "source": "one", "kind": "not_m3u", "outcome": "http_error",
                 "expected_sha256": bad["sha256"], "hash_valid": True, "copy_index": 1,
                 "table": "snapshots", "checked_at": "2027-01-03"},
            ],
        }
        self.save_manifest()

    def save_manifest(self):
        path = self.root / "manifest.json"
        path.write_text(json.dumps(self.manifest))
        path.chmod(0o600)

    def test_retains_distinct_source_identity_and_all_provenance(self):
        result = prepare_import.reconcile(self.root, self.config, self.scopes, self.inventory)
        self.assertEqual(result["summary"]["playlist_source_versions"], 4)
        manual = next(item for item in result["playlist_inputs"] if item["source_id"] == "manual")
        self.assertEqual(len(manual["provenance"]), 2)
        self.assertEqual(result["sources"]["manual"]["disposition"], "historical_capture_available")
        self.assertEqual(len(result["excluded_responses"]), 1)
        self.assertEqual(result["historical_copies"][0]["validation"], "sqlite_quick_check_ok")
        self.assertEqual(len(result["archived_files"]), 6)
        prepare_import.write_manifest(self.root / "import-plan.json", result)
        inputs = list(prepare_import.iter_verified_inputs(self.root))
        self.assertEqual(len(inputs), 4)
        self.assertTrue(all(data == self.body for _, data in inputs))

    def test_detects_tampering_and_untracked_files(self):
        (self.root / "remote/a.m3u").write_bytes(b"tampered")
        with self.assertRaisesRegex(ValueError, "Huella o tamaño"):
            prepare_import.reconcile(self.root, self.config, self.scopes, self.inventory)
        (self.root / "remote/a.m3u").write_bytes(self.body)
        self.file_record("remote/extra.m3u", self.body)
        with self.assertRaisesRegex(ValueError, "no conciliados"):
            prepare_import.reconcile(self.root, self.config, self.scopes, self.inventory)

    def test_detects_configuration_change_and_bad_historical_hash(self):
        self.config["sources"]["one"]["url"] = "https://example.test/other"
        with self.assertRaisesRegex(ValueError, "configuración cambió"):
            prepare_import.reconcile(self.root, self.config, self.scopes, self.inventory)
        self.config["sources"]["one"]["url"] = "https://example.test/list.m3u"
        self.manifest["historical_captures"][0]["expected_sha256"] = "0" * 64
        self.save_manifest()
        with self.assertRaisesRegex(ValueError, "huella original"):
            prepare_import.reconcile(self.root, self.config, self.scopes, self.inventory)

    def test_detects_omitted_historical_snapshots_and_stale_plan(self):
        result = prepare_import.reconcile(self.root, self.config, self.scopes, self.inventory)
        prepare_import.write_manifest(self.root / "import-plan.json", result)
        self.manifest["historical_captures"].pop()
        self.save_manifest()
        with self.assertRaisesRegex(ValueError, "desactualizado"):
            list(prepare_import.iter_verified_inputs(self.root))
        with self.assertRaisesRegex(ValueError, "no concuerdan"):
            prepare_import.reconcile(self.root, self.config, self.scopes, self.inventory)

    def test_rejects_non_private_or_escaping_files(self):
        self.manifest["sources"]["one"]["file"] = "../outside"
        self.save_manifest()
        with self.assertRaisesRegex(ValueError, "Ruta de captura"):
            prepare_import.reconcile(self.root, self.config, self.scopes, self.inventory)
        self.manifest["sources"]["one"]["file"] = "remote/a.m3u"
        self.save_manifest()
        os.chmod(self.root / "remote/a.m3u", 0o644)
        with self.assertRaisesRegex(ValueError, "no privada"):
            prepare_import.reconcile(self.root, self.config, self.scopes, self.inventory)


if __name__ == "__main__":
    unittest.main()
