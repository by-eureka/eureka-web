"""Commit and restore decisions with the Git process supplied at the boundary."""
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import call, patch

import project_git as pg


PID = "00000000-0000-4000-8000-000000000011"
BASE, TREE, BLOB, RESULT = (ch * 40 for ch in "abcd")
AUTHOR = ("Ada", "ada@example.test")
USER = {"id": "author", "email": AUTHOR[1]}


class GitCommands(unittest.TestCase):
    def test_process_input_output_exit_status_and_error_diagnostic(self):
        with patch.object(pg.subprocess, "run") as run:
            run.return_value = subprocess.CompletedProcess([], 0, b"output", b"")
            self.assertEqual(pg.git(Path("repository"), "hash-object", "--stdin", data=b"input", env={"GIT_INDEX_FILE": "scratch"}), b"output")
            args, kwargs = run.call_args
            self.assertEqual(args[0], ["git", "--git-dir", "repository", "hash-object", "--stdin"])
            self.assertEqual(kwargs["input"], b"input")
            self.assertEqual(kwargs["env"]["GIT_INDEX_FILE"], "scratch")
            run.return_value = subprocess.CompletedProcess([], 1, b"", b"cannot update ref")
            self.assertEqual(pg.git(Path("repository"), "update-ref", check=False), b"")
            with self.assertRaisesRegex(RuntimeError, "git update-ref: cannot update ref"):
                pg.git(Path("repository"), "update-ref")

    def test_repository_creation_initializes_only_a_new_project(self):
        root = Path(self.enterContext(TemporaryDirectory()))
        with patch.object(pg, "REPOS", root), patch.object(pg.subprocess, "run") as run:
            with self.assertRaises(pg.Refused):
                pg.repo("unknown")
            folder = pg.repo(PID)
            pg.create(PID)
            run.assert_called_once_with(["git", "init", "--bare", "--quiet", "--initial-branch", "main", str(folder)], check=True, capture_output=True)
            folder.mkdir()
            (folder / "HEAD").touch()
            pg.create(PID)
            self.assertEqual(run.call_count, 1)


class Commit(unittest.TestCase):
    def setUp(self):
        self.branch = "eureka/review"
        self.tip = self.enterContext(patch.object(pg, "rev", return_value=BASE))
        self.output = {"read-tree": b"", "ls-files": b"", "update-index": b"", "hash-object": BLOB.encode(),
                       "write-tree": TREE.encode(), "rev-parse": BASE.encode(), "commit-tree": RESULT.encode(), "update-ref": b""}
        self.git = self.enterContext(patch.object(pg, "git", side_effect=lambda _, cmd, *args, **kwargs: self.output[cmd]))

    def commands(self, name):
        return [c for c in self.git.call_args_list if c.args[1] == name]

    def test_writes_utf8_and_deletes_a_file_in_one_index_and_pins_the_old_tip(self):
        changes = [{"path": "New.lean", "create": True, "content": "∀ n"}, {"path": "Old.lean", "delete": True}]
        self.assertEqual(pg.commit(PID, changes, "  Update proof  ", AUTHOR, expected_head=BASE), (RESULT, True))
        git_dir = pg.repo(PID)
        self.assertEqual(self.commands("hash-object")[0], call(git_dir, "hash-object", "-w", "--stdin", data="∀ n".encode()))
        write, delete = self.commands("update-index")
        self.assertEqual(write.args[2:], ("--add", "--cacheinfo", f"100644,{BLOB},New.lean"))
        self.assertEqual(delete.kwargs["data"], ("0 " + "0" * 40 + "\tOld.lean\n").encode())
        index_env = write.kwargs["env"]
        self.assertEqual(index_env, delete.kwargs["env"])
        self.assertFalse(Path(index_env["GIT_INDEX_FILE"]).parent.exists())
        build, = self.commands("commit-tree")
        self.assertEqual(build.args[2:], (TREE, "-p", BASE, "-m", "Update proof"))
        self.assertEqual([build.kwargs["env"][k] for k in ("GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL")], list(AUTHOR))
        self.assertEqual(self.commands("update-ref"), [call(git_dir, "update-ref", "refs/heads/main", RESULT, BASE)])

    def test_first_commit_has_no_parent_and_only_claims_an_unborn_branch(self):
        self.tip.return_value = None
        result = pg.commit(PID, [{"path": "Main.lean", "content": ""}], "", ("", ""), expected_head="")
        self.assertEqual(result, (RESULT, True))
        self.assertFalse(self.commands("read-tree"))
        build, = self.commands("commit-tree")
        self.assertEqual(build.args[2:], (TREE, "-m", "Update"))
        self.assertEqual(build.kwargs["env"]["GIT_AUTHOR_NAME"], "Someone")
        self.assertEqual(self.commands("update-ref")[0].args[-1], "")

    def test_rename_uses_the_original_blob_and_mode_and_rejects_missing_or_occupied_paths(self):
        def list_source(_, cmd, *args, **kwargs):
            if cmd == "ls-files" and "-s" in args:
                return f"100755 {BLOB} 0\tBuild.sh\0".encode()
            return self.output[cmd]
        self.git.side_effect = list_source
        pg.commit(PID, [{"path": "Build.sh", "rename": "scripts/Build.sh"}], "Move", AUTHOR)
        self.assertEqual(self.commands("update-index")[-1].args[-1], f"100755,{BLOB},scripts/Build.sh")
        self.assertFalse(self.commands("hash-object"))
        for target, tracked in [("scripts/Build.sh", "scripts"), ("Build", "Build/sub.sh"), ("Existing.sh", "Existing.sh")]:
            with self.subTest(target=target):
                self.git.reset_mock()
                self.output["ls-files"] = tracked.encode() + b"\0"
                with self.assertRaises(pg.Refused) as err:
                    pg.commit(PID, [{"path": "Build.sh", "rename": target}], "Move", AUTHOR)
                self.assertEqual(err.exception.status, 409)
                self.assertFalse(self.commands("update-ref"))
        self.git.reset_mock()
        with self.assertRaisesRegex(pg.Refused, "does not exist"):
            pg.commit(PID, [{"path": "Missing.sh", "rename": "Other.sh"}], "Move", AUTHOR)
        self.assertFalse(self.commands("update-ref"))

    def test_no_change_keeps_the_tip_or_creates_the_requested_branch_without_a_new_commit(self):
        self.output["rev-parse"] = TREE.encode()
        self.output["ls-files"] = f"100644 {BLOB} 0\tMain.lean\0".encode()
        self.assertEqual(pg.commit(PID, [{"path": "Main.lean", "rename": "Main.lean"}], "", AUTHOR), (BASE, False))
        self.assertFalse(self.commands("update-index"))
        self.assertFalse(self.commands("update-ref"))
        self.tip.return_value = None
        self.assertEqual(pg.commit(PID, [], "", AUTHOR, branch=self.branch, parent=BASE), (BASE, False))
        self.assertEqual(self.commands("update-ref"), [call(pg.repo(PID), "update-ref", "refs/heads/" + self.branch, BASE, "")])
        self.assertFalse(self.commands("commit-tree"))

    def test_a_merge_keeps_both_parents_even_when_the_restore_tree_matches_the_current_tree(self):
        self.output["rev-parse"] = TREE.encode()
        self.assertEqual(pg.commit(PID, [], "Accept", AUTHOR, tree_from=BLOB, extra_parent=RESULT), (RESULT, True))
        self.assertEqual(self.commands("read-tree")[0].args[-1], BLOB)
        self.assertEqual(self.commands("commit-tree")[0].args[2:], (TREE, "-p", BASE, "-p", RESULT, "-m", "Accept"))

    def test_oversized_or_missing_text_and_a_stale_tip_never_publish_partial_work(self):
        for content in (None, "∀" * 3):
            with self.subTest(content=content), patch.object(pg, "MAX_FILE", 7), self.assertRaises(pg.Refused):
                pg.commit(PID, [{"path": "A.lean", "content": "ok"}, {"path": "B.lean", "content": content}], "", AUTHOR)
        self.assertFalse(self.commands("update-ref"))
        self.git.reset_mock()
        with self.assertRaises(pg.Refused) as err:
            pg.commit(PID, [], "", AUTHOR, expected_head=RESULT)
        self.assertEqual(err.exception.status, 409)
        self.git.assert_not_called()

    def test_reference_write_distinguishes_a_competing_writer_from_a_git_storage_error(self):
        def disk_error(_, command, *args, **kwargs):
            if command == "update-ref":
                raise RuntimeError("could not update the reference")
            return self.output[command]
        self.git.side_effect = disk_error
        for existing, observed in [(BASE, BASE), (BASE, RESULT), (None, RESULT)]:
            with self.subTest(existing=existing, observed=observed):
                self.tip.side_effect = [existing, observed]
                self.output["rev-parse"] = TREE.encode() if existing is None else BASE.encode()
                error = RuntimeError if existing == observed else pg.Refused
                with self.assertRaises(error) as err:
                    pg.commit(PID, [], "", AUTHOR, branch=self.branch, parent=BASE)
                if error is pg.Refused:
                    self.assertEqual(err.exception.status, 409)


class ProjectSources(unittest.TestCase):
    def setUp(self):
        self.commit = self.enterContext(patch.object(pg, "commit", return_value=(RESULT, True)))
        self.moved = self.enterContext(patch.object(pg, "moved"))
        self.event = self.enterContext(patch.object(pg, "event"))

    def test_restore_uses_the_exact_saved_tree_and_records_only_an_effective_change(self):
        with patch.object(pg, "rev", side_effect=[None, BASE, BASE]) as rev:
            with self.assertRaises(pg.Refused) as err:
                pg.restore(PID, USER, {"commit": RESULT})
            self.assertEqual(err.exception.status, 404)
            self.commit.assert_not_called()
            self.assertEqual(pg.restore(PID, USER, {"commit": BASE}), {"head": RESULT, "changed": True})
            self.assertEqual(self.commit.call_args.kwargs, {"tree_from": BASE, "expected_head": None})
            self.commit.return_value = (RESULT, False)
            self.assertEqual(pg.restore(PID, USER, {"commit": BASE, "base": RESULT}), {"head": RESULT, "changed": False})
            self.assertEqual(self.commit.call_args.kwargs, {"tree_from": BASE, "expected_head": RESULT})
            self.assertEqual(rev.call_args_list, [call(PID, RESULT), call(PID, BASE), call(PID, BASE)])
            self.moved.assert_called_once_with(PID, RESULT)
            self.event.assert_called_once_with(PID, USER, "restored", {"commit": RESULT, "to": BASE})

    def test_pasted_and_fetched_sources_preserve_their_names_and_record_the_saved_revision(self):
        with patch.object(pg.harness_jobs, "normalize_arxiv", return_value="math/0201001"), \
             patch.object(pg.harness_jobs, "fetch_arxiv", return_value=("source", "A paper")):
            result = pg.add_source(PID, USER, {"arxiv": "math/0201001"})
            self.assertEqual(result, {"path": "sources/arXiv-math_0201001.tex", "head": RESULT})
            self.assertIn("A paper", self.commit.call_args.args[2])
        self.commit.return_value = (RESULT, False)
        for body, name in [({"name": "notes/A file.pdf", "text": "body"}, "A_file.pdf.txt"),
                           ({"text": "body"}, "notes.md"), ({"name": "folder/", "text": "body"}, "notes.md")]:
            result = pg.add_source(PID, USER, body)
            self.assertEqual(result, {"path": "sources/" + name, "head": RESULT})
            self.assertEqual(self.commit.call_args.args[1], [{"path": result["path"], "content": "body"}])
        self.moved.assert_called_once()
        self.event.assert_called_once()

    def test_empty_source_is_rejected_and_oversized_utf8_ends_with_the_truncation_notice(self):
        for value in (None, "   "):
            with self.assertRaisesRegex(pg.Refused, "source is empty"):
                pg.add_source(PID, USER, {"text": value})
        self.commit.assert_not_called()
        with patch.object(pg, "MAX_FILE", 256):
            pg.add_source(PID, USER, {"text": "λ" * 140})
        saved = self.commit.call_args.args[1][0]["content"]
        self.assertTrue(saved.startswith("λ" * 28))
        self.assertIn("[cut:", saved)
        self.assertLessEqual(len(saved.encode()), 256)
