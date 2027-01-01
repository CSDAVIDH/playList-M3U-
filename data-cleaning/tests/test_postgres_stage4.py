import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from unittest import mock


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import postgres_stage4


class PostgreSQLStage4Tests(unittest.TestCase):
    def test_assessments_keep_group_identity_and_pending_status(self):
        with closing(sqlite3.connect(":memory:")) as db:
            db.execute("CREATE TABLE stage3_groups(id TEXT,metadata_json TEXT)")
            group = {"type": "tv", "metadata_variants": {"name": ["News 24/7"], "group_name": []}}
            db.execute("INSERT INTO stage3_groups VALUES (?,?)", ("group", json.dumps(group)))
            result = list(postgres_stage4.rows(db, "stage4_assessments"))
        self.assertEqual(result[0]["group_id"], "group")
        self.assertEqual(result[0]["modality"], "linear_24_7_candidate")
        self.assertEqual(result[0]["operational_status"], "PENDING")

    def test_target_rejects_nonlocal_port_before_using_backup(self):
        info = [{"Name": "/m3ua-postgres", "State": {"Running": True}, "NetworkSettings": {
            "Ports": {"5432/tcp": [{"HostIp": "0.0.0.0", "HostPort": "5433"}]}}}]
        with mock.patch.object(postgres_stage4, "docker", return_value=json.dumps(info).encode()):
            with self.assertRaises(ValueError):
                postgres_stage4.verify_target(Path("/not-used"))

    def test_reconciliation_accepts_unordered_postgresql_rows(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            database = root / "input.sqlite"
            database.write_bytes(b"fixture")
            output = root / "postgres_summary.json"
            checksums = {"first": {"count": 1, "sha256": "a" * 64},
                         "second": {"count": 2, "sha256": "b" * 64}}
            result = (f"second|2|{'b' * 64}\nfirst|1|{'a' * 64}\n").encode()
            with mock.patch.object(postgres_stage4, "docker", side_effect=[result, b"0|0|0", b"0"]):
                summary = postgres_stage4.reconcile(
                    database, postgres_stage4.digest_file(database), "backup", output, checksums)
            self.assertEqual(len(summary["tables"]), 2)
            self.assertEqual(summary["public_grants"], 0)
            self.assertTrue(output.exists())


if __name__ == "__main__":
    unittest.main()
