"""Project persistence decisions with Git objects and Storage I/O supplied at the boundary."""
import io
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, call, patch

import project_git as pg


PID = "00000000-0000-4000-8000-000000000011"
USER = {"id": "test-user", "email": "owner@example.invalid"}
REV = "a" * 40


class BackupPolicy(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.enterContext(patch.object(pg, "REPOS", self.root))
        self.enterContext(patch.object(pg, "changed_repos", set()))

    def test_full_round_recovers_unmarked_repos_and_retries_only_failed_uploads(self):
        for name in ["one.git", "two.git", "empty.git", "scratch"]:
            (self.root / name).mkdir()
        results = {"one": 14, "empty": 0, "two": OSError("offline")}
        def upload(pid):
            outcome = results[pid]
            if isinstance(outcome, Exception):
                raise outcome
            return outcome
        with patch.object(pg, "backup", side_effect=upload) as backup:
            self.assertEqual(pg.backup_round(everything=True), (1, 1))
            self.assertEqual(pg.changed_repos, {"two"})
            self.assertEqual(backup.call_args_list, [call("empty"), call("one"), call("two")])
            results["two"] = 17
            backup.reset_mock()
            self.assertEqual(pg.backup_round(), (1, 0))
            self.assertEqual(pg.backup_round(), (0, 0))
            backup.assert_called_once_with("two")

    def test_disabled_or_empty_project_skips_storage(self):
        with patch.object(pg, "storage") as storage, patch.object(pg, "git", return_value=b"") as git:
            with patch.object(pg, "BACKUP_BUCKET", ""):
                self.assertEqual(pg.backup(PID), 0)
            with patch.object(pg, "BACKUP_BUCKET", "fixture"):
                self.assertEqual(pg.backup(PID), 0)
                folder = pg.repo(PID)
                folder.mkdir()
                (folder / "HEAD").touch()
                self.assertEqual(pg.backup(PID), 0)
            git.assert_called_once_with(folder, "for-each-ref", "--count=1")
            storage.assert_not_called()

    def test_backup_loop_attempts_recovery_then_processes_changes_at_the_configured_interval(self):
        rounds = [RuntimeError("storage unavailable"), (1, 1), (0, 0), (2, 0)]
        with patch.object(pg, "backup_round", side_effect=rounds) as run, patch.object(pg.time, "sleep",
                side_effect=[None, None, None, KeyboardInterrupt]) as sleep, self.assertRaises(KeyboardInterrupt):
            pg.backup_loop()
        self.assertEqual(run.call_args_list, [call(everything=True)] + [call(everything=False)] * 3)
        self.assertEqual(sleep.call_args_list, [call(pg.BACKUP_EVERY)] * 4)

    def test_storage_sends_exact_bundle_bytes_and_the_requested_object_path(self):
        key = self.root / "key"
        key.write_text("local-fixture")
        payload = b"Git bundle fixture\x00\xff"
        with patch.object(pg, "SERVICE_KEY_FILE", key), patch.object(pg, "SUPABASE", "http://storage.invalid"), \
             patch("urllib.request.urlopen", return_value=io.BytesIO(b"stored")) as transport:
            result = pg.storage("POST", "object/backup/project.bundle", payload, {"x-upsert": "true"})
        request = transport.call_args.args[0]
        self.assertEqual(result, b"stored")
        self.assertEqual((request.method, request.full_url, request.data), ("POST", "http://storage.invalid/storage/v1/object/backup/project.bundle", payload))
        self.assertEqual(request.get_header("X-upsert"), "true")
        self.assertEqual(request.get_header("Apikey"), "local-fixture")
        self.assertEqual(transport.call_args.kwargs["timeout"], 300)


class ProjectViews(unittest.TestCase):
    def test_display_budget_counts_utf8_bytes_and_reads_only_eligible_blobs(self):
        entries = [{"path": name, "size": size, "blob": blob} for name, size, blob in [
            ("A.lean", 2, "first"), ("B.lean", 3, "second"), ("notes.md", 1, "excluded"),
            ("paper.pdf", 2, "binary"), ("large.lean", 50, "too-large")]]
        data = b"first blob 2\n" + "α".encode() + b"\nsecond blob 3\nabc\n"
        with patch.object(pg, "tree", return_value=(REV, entries)), patch.object(pg, "git", return_value=data) as git, \
             patch.multiple(pg, MAX_FILE=5, MAX_TREE=4):
            head, files = pg.files(PID, REV, only=lambda p: p.endswith(".lean"))
            self.assertEqual((head, files), (REV, [{"path": "A.lean", "content": "α"}]))
            git.assert_called_once_with(pg.repo(PID), "cat-file", "--batch", data=b"first\nsecond\n")
            git.reset_mock()
            self.assertEqual(pg.files(PID, REV, only=lambda p: False), (REV, []))
            git.assert_not_called()

    def test_worker_reads_modules_and_source_at_the_queued_revision(self):
        modules = [{"path": "Main.lean", "content": "import Helper"}, {"path": "Helper.lean", "content": "def x := 2"}]
        job = {"workflow": "formalize", "spec": {"project": PID, "commit": REV, "primary": "Main.lean",
               "source": "sources/note.tex", "prompt": "formalize the passage"}}
        with patch.object(pg, "lean_files", return_value=modules) as files, patch.object(pg, "read", return_value="Lemma 2") as read:
            prepared = pg.job_inputs(job)
            files.assert_called_once_with(PID, REV)
            read.assert_called_once_with(PID, "sources/note.tex", REV)
            self.assertEqual(prepared["lean"], "import Helper")
            self.assertEqual(prepared["spec"], {"files": modules, "prompt": "formalize the passage", "primary": "Main.lean",
                             "partial": True, "paper": {"text": "Lemma 2", "name": "sources/note.tex"}})
            self.assertIn("commit", job["spec"])
            read.reset_mock()
            empty = pg.job_inputs({**job, "workflow": "disprove", "spec": {**job["spec"], "refute": "example"}})
            self.assertEqual(empty["spec"]["refute"], "example")
            self.assertNotIn("paper", empty["spec"])
            read.assert_not_called()

    def test_missing_or_empty_modules_preserve_a_usable_starting_file(self):
        job = {"workflow": "draft", "spec": {"project": PID, "commit": REV, "source": "sources/missing.tex"}}
        with patch.object(pg, "read", return_value=None), patch.object(pg, "lean_files", return_value=[]) as files:
            prepared = pg.job_inputs(job)
            self.assertEqual(prepared["lean"], "import Mathlib\n")
            self.assertEqual(prepared["spec"]["files"], [{"path": "Main.lean", "content": "import Mathlib\n"}])
            self.assertNotIn("paper", prepared["spec"])
            files.return_value = [{"path": "Empty.lean", "content": ""}]
            self.assertEqual(pg.job_inputs(job)["lean"], "-- (empty)\n")

    def test_suggestion_compares_the_original_proof_the_worker_result_and_the_current_file(self):
        rid = "00000000-0000-4000-8000-000000000017"
        row = {"base_commit": "before", "result_commit": "candidate"}
        delta = [{"path": "Main.lean", "before": "sorry", "after": "rfl"}]
        with patch.object(pg, "request_row", return_value=row), patch.object(pg, "rev", return_value=REV), \
             patch.object(pg, "read", return_value="by decide") as read, patch.object(pg, "diff", return_value=delta) as diff:
            out = pg.suggestion(PID, rid)
            self.assertEqual(out["head"], REV)
            self.assertEqual(out["files"], [{"path": "Main.lean", "base": "sorry", "before": "by decide", "after": "rfl", "moved": True}])
            read.assert_called_once_with(PID, "Main.lean", REV)
            diff.assert_called_once_with(PID, "before", "candidate")
            row["result_commit"] = None
            self.assertEqual(pg.suggestion(PID, rid)["files"], [])
            self.assertEqual(diff.call_count, 1)


class ProjectNotifications(unittest.TestCase):
    def test_head_is_persisted_before_callbacks_and_a_failing_callback_does_not_skip_the_next(self):
        actions = Mock()
        with patch.object(pg, "rest", actions.database), patch.object(pg, "after_main", [actions.first, actions.second]):
            actions.first.side_effect = OSError("remote offline")
            pg.moved(PID, REV)
        self.assertEqual([c[0] for c in actions.mock_calls], ["database", "first", "second"])
        path, method, body = actions.database.call_args.args
        self.assertEqual((path, method, body["head"], body["repo_ready"]), (f"engine_projects?id=eq.{PID}", "PATCH", REV, True))
        actions.second.assert_called_once_with(PID, REV)

    def test_project_metadata_transport_and_empty_write_response(self):
        with TemporaryDirectory() as tmp, patch.object(pg, "SUPABASE", "http://store.invalid"), \
             patch.object(pg, "SERVICE_KEY_FILE", Path(tmp) / "key"), patch("urllib.request.urlopen") as transport:
            pg.SERVICE_KEY_FILE.write_text("fixture-key")
            transport.side_effect = [io.BytesIO(json.dumps([{"id": PID}]).encode()), io.BytesIO(b"")]
            self.assertEqual(pg.project(PID)["id"], PID)
            first = transport.call_args.args[0]
            self.assertEqual(first.get_header("Apikey"), "fixture-key")
            self.assertIsNone(first.get_header("Authorization"))
            pg.SERVICE_KEY_FILE.write_text("eyJfixture-key")
            pg.event(PID, USER, "restored", {"commit": REV})
            req = transport.call_args.args[0]
            self.assertEqual(req.method, "POST")
            self.assertEqual(req.get_header("Authorization"), "Bearer eyJfixture-key")
            self.assertEqual(req.get_header("Prefer"), "return=minimal")
            self.assertEqual(json.loads(req.data)["payload"], {"commit": REV})
