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

    def test_round_continues_after_one_failed_upload_and_honors_manual_refresh(self):
        for name in ["one.git", "two.git", "empty.git", "scratch"]:
            (self.root / name).mkdir()
        with patch.object(pg, "backup", side_effect=[0, OSError("offline"), 14, 0, 17, 0]) as backup:
            self.assertEqual(pg.backup_round(everything=True), (1, 1))
            self.assertEqual(pg.backup_round(), (1, 0))
            self.assertEqual(backup.call_args_list, [call(name, force=force)
                for force in (True, False) for name in ("empty", "one", "two")])

    def test_receipt_tracks_uploaded_refs_across_failed_acknowledgement_and_bucket_changes(self):
        folder = pg.repo(PID)
        folder.mkdir()
        (folder / "HEAD").touch()
        main = REV.encode() + b" refs/heads/main\n"
        proof = b"b" * 40 + b" refs/heads/eureka/proof\n"
        live = main
        head = b""
        def git(_, command, *args, **kwargs):
            if command == "for-each-ref":
                return live
            if command == "rev-parse":
                return head
            if args[0] == "create":
                Path(args[1]).write_bytes(b"fixture bundle")
                return b""
            self.assertEqual(args[0], "list-heads")
            return live + (head + b" HEAD\n" if head else b"")
        with patch.object(pg, "git", side_effect=git), patch.object(pg, "storage") as upload:
            self.assertEqual(pg.backup(PID, force=False), len(b"fixture bundle"))
            self.assertEqual(pg.backup(PID, force=False), 0)
            live = main + proof
            upload.side_effect = OSError("acknowledgement lost")
            with self.assertRaises(OSError):
                pg.backup(PID, force=False)
            live = main
            upload.side_effect = None
            self.assertGreater(pg.backup(PID, force=False), 0)
            self.assertEqual(pg.backup(PID, force=False), 0)
            with patch.object(pg, "BACKUP_BUCKET", "new-bucket"):
                self.assertGreater(pg.backup(PID, force=False), 0)
            head = REV.encode()
            self.assertGreater(pg.backup(PID, force=False), 0)
            self.assertEqual(pg.backup(PID, force=False), 0)
            self.assertEqual(upload.call_count, 5)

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
            git.assert_called_once_with(folder, "for-each-ref", "--format=%(objectname) %(refname)")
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

    def test_worker_reads_only_usable_lean_modules_and_finishes_a_complete_blob_batch(self):
        items = [("Main.lean", "module"), ("Proofs/Test.lean", "private"), ("notes.md", "notes"), ("a file.lean", "words")]
        entries = [{"path": name, "size": 1, "blob": blob} for name, blob in items]
        with patch.object(pg, "tree", return_value=(REV, entries)), patch.object(pg, "git", return_value=b"module blob 1\nx\n") as git:
            self.assertEqual(pg.lean_files(PID, REV), [{"path": "Main.lean", "content": "x"}])
            self.assertEqual(git.call_args.kwargs["data"], b"module\n")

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


class ProjectFileWrites(unittest.TestCase):
    def setUp(self):
        self.tip = "b" * 40
        self.rev = self.enterContext(patch.object(pg, "rev", side_effect=lambda pid, ref=pg.MAIN: self.tip if ref == pg.MAIN else REV))
        self.git = self.enterContext(patch.object(pg, "git", return_value=b""))
        self.commit = self.enterContext(patch.object(pg, "commit", return_value=("c" * 40, True)))
        self.moved = self.enterContext(patch.object(pg, "moved"))
        self.event = self.enterContext(patch.object(pg, "event"))

    def test_stale_rename_checks_both_names_and_commits_onto_the_observed_tip(self):
        changes = [{"path": "Old.lean", "rename": "New.lean"}, {"path": "New.lean", "content": "edited"}]
        response = pg.save(PID, USER, {"base": REV, "changes": changes, "message": "  Move proof  "})
        self.assertEqual(response, {"head": "c" * 40, "changed": True})
        self.git.assert_called_once_with(pg.repo(PID), "diff", "--no-renames", "--name-only", "-z", REV,
                                         self.tip, "--", "New.lean", "Old.lean")
        self.commit.assert_called_once_with(PID, changes, "Move proof", pg.author_of(USER), expected_head=self.tip)
        self.moved.assert_called_once_with(PID, response["head"])
        self.assertEqual(self.event.call_args.args[-1], {"commit": response["head"], "message": "Move proof", "files": ["Old.lean", "New.lean"]})

    def test_a_concurrent_change_to_either_end_refuses_the_whole_rename(self):
        for name in ("Old.lean", "New.lean"):
            self.git.return_value = name.encode() + b"\0"
            with self.subTest(name=name), self.assertRaises(pg.Refused) as error:
                pg.save(PID, USER, {"base": REV, "changes": [{"path": "Old.lean", "rename": "New.lean"}]})
            self.assertEqual(error.exception.status, 409)
            self.assertIn(name, str(error.exception))
        self.commit.assert_not_called()
        self.moved.assert_not_called()
        self.event.assert_not_called()

    def test_missing_revision_and_malformed_changes_cannot_write_or_notify(self):
        self.rev.side_effect = lambda pid, ref=pg.MAIN: self.tip if ref == pg.MAIN else None
        for base in ("no revision", REV, 123):
            with self.subTest(base=base), self.assertRaises(pg.Refused) as error:
                pg.save(PID, USER, {"base": base, "changes": [{"path": "One.lean", "content": ""}]})
            self.assertEqual(error.exception.status, 409)
        for changes in (None, [], [{"path": "X"}] * 201, ["missing path"], [{}]):
            with self.subTest(changes=type(changes)), self.assertRaises(pg.Refused) as error:
                pg.save(PID, USER, {"changes": changes})
            self.assertEqual(error.exception.status, 400)
        self.git.assert_not_called()
        self.commit.assert_not_called()

    def test_retry_of_an_unchanged_save_has_no_duplicate_activity(self):
        changes = [{"path": name + ".lean", "content": ""} for name in ("A", "B", "C", "D")]
        self.commit.return_value = self.tip, False
        self.assertEqual(pg.save(PID, USER, {"base": self.tip, "changes": changes}), {"head": self.tip, "changed": False})
        self.assertEqual(self.commit.call_args.args[2], "Edit A.lean, B.lean, C.lean and 1 more")
        self.git.assert_not_called()
        self.moved.assert_not_called()
        self.event.assert_not_called()

    def test_initialization_keeps_all_legacy_files_and_reuses_an_existing_repository(self):
        rows = [{"engine_files": {"name": "my proof.lean", "content": "first"}},
                {"engine_files": {"name": "My proof.LEAN", "content": "second"}},
                {"engine_files": {"name": "2/Intro.lean", "content": "third"}}, {"engine_files": None}]
        with patch.object(pg, "create"), patch.object(pg, "rest", return_value=rows) as rest, \
             patch.object(pg, "record_head", side_effect=[True, False]) as record, patch.object(pg, "notify_main") as notify:
            self.rev.side_effect = [None, self.tip]
            self.assertEqual(pg.init(PID, USER), "c" * 40)
            self.assertEqual(self.commit.call_args.args[1], [
                {"path": "My_proof.lean", "content": "first"}, {"path": "My_proof_.lean", "content": "second"},
                {"path": "F2/Intro.lean", "content": "third"}, {"path": "File.lean", "content": ""}])
            self.assertEqual(pg.init(PID, USER), self.tip)
            rest.assert_called_once()
            self.commit.assert_called_once()
            self.assertEqual([c.kwargs["pending_only"] for c in record.call_args_list], [False, True])
            notify.assert_called_once_with(PID, "c" * 40)

    def test_new_empty_project_gets_one_importable_starting_file(self):
        self.rev.side_effect = None
        self.rev.return_value = None
        with patch.object(pg, "create"), patch.object(pg, "rest", return_value=[]):
            pg.init(PID, USER)
        self.assertEqual(self.commit.call_args.args[1], [{"path": "Main.lean", "content": "import Mathlib\n"}])


class ProjectReadContract(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(pg, "HERE", Path(self.enterContext(TemporaryDirectory()))))
        self.proj = {"id": PID, "user_id": USER["id"], "is_public": True}
        self.enterContext(patch.object(pg, "project", return_value=self.proj))
        self.exists = self.enterContext(patch.object(pg, "exists", return_value=True))
        self.rev = self.enterContext(patch.object(pg, "rev", return_value=REV))

    def get(self, action, **query):
        return pg.dispatch("GET", PID, [action], USER, {}, query)

    def test_new_repository_returns_empty_tree_files_and_history(self):
        self.exists.return_value = False
        for action in ("tree", "files"):
            self.assertEqual(self.get(action), {"head": None, "files": [], "paths": [], "role": "owner", "owner": USER["id"]})
        self.assertEqual(self.get("log"), {"head": None, "commits": []})

    def test_filtered_history_uses_the_revision_returned_to_the_reader(self):
        commits = [{"commit": "previous"}]
        self.rev.side_effect = [REV, REV, REV, None]
        with patch.object(pg, "log", return_value=commits) as log:
            self.assertEqual(self.get("log", path="A.lean", limit="3"), {"head": REV, "commits": commits})
            self.assertEqual(self.get("log", ref="missing"), {"head": None, "commits": []})
            log.assert_called_once_with(PID, REV, "A.lean", 3)

    def test_listing_includes_paths_outside_the_display_budget_but_never_exposes_object_ids(self):
        visible = [{"path": "A.lean", "content": "first"}]
        entries = [{"path": "A.lean", "size": 5, "blob": "first-object"}, {"path": "large.txt", "size": pg.MAX_FILE + 1, "blob": "large-object"}]
        with patch.object(pg, "tree", return_value=(REV, entries)) as tree, patch.object(pg, "files", return_value=(REV, visible)) as files:
            listing = self.get("files", ref="historical")
            files.assert_called_once_with(PID, "historical")
            tree.assert_called_once_with(PID, REV)
            summary = self.get("tree", ref="historical")
            self.assertEqual(listing["files"], visible)
            self.assertEqual(listing["paths"], summary["files"])
            self.assertEqual(listing["paths"], [{"path": e["path"], "size": e["size"]} for e in entries])
            self.assertEqual(listing["head"], summary["head"])

    def test_file_read_preserves_empty_text_and_reports_missing_files(self):
        with patch.object(pg, "read", side_effect=["", None]) as read:
            got = self.get("file", ref="snapshot", path="A.lean")
            self.assertEqual((got["head"], got["content"], got["path"]), (REV, "", "A.lean"))
            read.assert_called_once_with(PID, "A.lean", REV)
            with self.assertRaises(pg.Refused) as error:
                self.get("file", path="gone.lean")
            self.assertEqual(error.exception.status, 404)

    def test_history_uses_the_selected_reference_path_and_page_size(self):
        with patch.object(pg, "log", return_value=[{"commit": REV}]) as log:
            self.assertEqual(self.get("log", ref="snapshot", path="A.lean", limit="8"), {"head": REV, "commits": [{"commit": REV}]})
            self.rev.assert_called_with(PID, "snapshot")
            log.assert_called_once_with(PID, REV, "A.lean", 8)

    def test_unknown_comparison_target_never_looks_like_a_deleted_project(self):
        self.rev.side_effect = lambda pid, ref=pg.MAIN: None if ref == "unknown" else REV
        for query in [{"from": REV, "to": "unknown"}, {"from": "unknown", "to": REV}]:
            with self.subTest(query=query), patch.object(pg, "diff") as diff:
                with self.assertRaises(pg.Refused) as missing:
                    self.get("diff", **query)
                self.assertEqual(missing.exception.status, 404)
                diff.assert_not_called()

    def test_comparing_two_explicit_versions_uses_their_commits_without_selecting_a_parent(self):
        older = "b" * 40
        with patch.object(pg, "rev", side_effect=[REV, older, REV]), patch.object(pg, "diff", return_value=[]) as diff:
            self.assertEqual(self.get("diff", **{"from": older, "to": REV}), {"from": older, "to": REV, "files": []})
            diff.assert_called_once_with(PID, older, REV)

    def test_commit_review_compares_the_first_parent_and_handles_the_first_commit(self):
        with patch.object(pg, "git", side_effect=[b"previous\n", b""]), patch.object(pg, "diff", return_value=[]) as diff:
            self.assertEqual(self.get("diff", to=REV, parent="1"), {"from": "previous", "to": REV, "files": []})
            self.assertEqual(self.get("diff", to=REV, parent="1"), {"from": None, "to": REV, "files": []})
            self.assertEqual(diff.call_args_list, [call(PID, "previous", REV), call(PID, None, REV)])


class GitObjects(unittest.TestCase):
    def test_branch_and_commit_references_resolve_independently(self):
        with patch.object(pg, "git", side_effect=[b"", (REV + "\n").encode(), (REV + "\n").encode()]) as git:
            self.assertIsNone(pg.rev(PID))
            self.assertEqual(pg.rev(PID, "eureka/review"), REV)
            self.assertEqual(pg.rev(PID, REV), REV)
            self.assertEqual([c.args[-1] for c in git.call_args_list],
                             ["refs/heads/main^{commit}", "refs/heads/eureka/review^{commit}", REV + "^{commit}"])
            with self.assertRaises(pg.Refused):
                pg.rev(PID, "")
            self.assertEqual(git.call_count, 3)

    def test_tree_is_bounded_for_browsing_and_keeps_blob_sizes_and_spaces(self):
        listing = (b"100644 blob a 12\tDoc Files/one note.md\0"
                   b"160000 commit c -\tshared\0"
                   b"100644 blob b 0\tMain.lean\0")
        with patch.object(pg, "rev", side_effect=[None, REV, REV]), patch.object(pg, "git", return_value=listing) as git:
            self.assertEqual(pg.tree(PID), (None, []))
            git.assert_not_called()
            expected = [{"path": "Doc Files/one note.md", "size": 12, "blob": "a"},
                        {"path": "Main.lean", "size": 0, "blob": "b"}]
            self.assertEqual(pg.tree(PID, REV), (REV, expected))
            with patch.object(pg, "MAX_PATHS", 1):
                self.assertEqual(pg.tree(PID), (REV, expected[:1]))

    def test_history_keeps_file_changes_subject_and_body_and_limits_path_queries(self):
        record = "\x1e" + "\x1f".join([REV, "Author", "reader@example.test", "2026-12-01", "Review",
                                         "Request with two lines\n\nSecond", "\nM\tMain.lean\n\nR100\tOld.lean\tNew.lean\n"])
        with patch.object(pg, "rev", side_effect=[None, REV, REV]), patch.object(pg, "git", return_value=record.encode()) as git:
            self.assertEqual(pg.log(PID), [])
            entry, = pg.log(PID, "review", path="Main.lean", limit=1001)
            self.assertIn("-500", git.call_args.args)
            self.assertEqual(git.call_args.args[-2:], ("--", "Main.lean"))
            self.assertEqual((entry["commit"], entry["subject"], entry["body"]), (REV, "Review", "Request with two lines\n\nSecond"))
            self.assertEqual(entry["files"], [{"status": "M", "path": "Main.lean"}, {"status": "R", "path": "New.lean"}])
            pg.log(PID, limit=0)
            self.assertIn("-1", git.call_args.args)

    def test_diff_reads_changed_text_at_both_revisions_and_keeps_binary_data_out_of_review(self):
        text = {("old", "A.lean"): "old", ("new", "A.lean"): "new", ("new", "Empty.md"): ""}
        def blob(pid, path, ref):
            return text.get((ref, path))
        listing = b"Empty.md\0A.lean\0figure.pdf\0"
        with patch.object(pg, "git", return_value=listing) as git, patch.object(pg, "read", side_effect=blob) as read:
            self.assertEqual(pg.diff(PID, None, None), [])
            git.assert_not_called()
            delta = pg.diff(PID, "old", "new")
            self.assertEqual(delta, [{"path": "A.lean", "before": "old", "after": "new"},
                                    {"path": "Empty.md", "before": None, "after": ""},
                                    {"path": "figure.pdf", "before": None, "after": None, "binary": True}])
            for old, new, field in [(None, "new", "before"), ("old", None, "after")]:
                self.assertTrue(all(row[field] is None for row in pg.diff(PID, old, new)))
            self.assertFalse(any(c.args[1] == "figure.pdf" for c in read.call_args_list))

    def test_blob_read_distinguishes_missing_objects_empty_and_unicode_source(self):
        with patch.object(pg, "rev", side_effect=[None, REV, REV, REV]), patch.object(pg.subprocess, "run") as run:
            self.assertIsNone(pg.read(PID, "Main.lean"))
            run.assert_not_called()
            run.side_effect = [Mock(returncode=1), Mock(returncode=0, stdout=b""), Mock(returncode=0, stdout="∀".encode())]
            self.assertIsNone(pg.read(PID, "Main.lean", REV))
            self.assertEqual(pg.read(PID, "Main.lean", REV), "")
            self.assertEqual(pg.read(PID, "Main.lean", REV), "∀")
            self.assertEqual(run.call_args.args[0][-1], REV + ":Main.lean")
