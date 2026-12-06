"""Unit tests for project_git.py against real temporary repositories (Supabase is faked).

    python3 -m unittest tests.test_project_git -v
"""
import json
import os
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Barrier, Event, Thread
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import project_git as pg  # noqa: E402

PID = "00000000-0000-4000-8000-000000000001"
RID = "00000000-0000-4000-8000-0000000000aa"
ALICE = {"id": "u-alice", "email": "alice@example.edu"}
A = "import Mathlib\n\ntheorem a : True := by\n  sorry\n"
B = "import Demo.Basic\n\ntheorem b : True := by\n  sorry\n"


class Base(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        saved = {n: getattr(pg, n) for n in ("REPOS", "rest", "after_main", "after_request")}
        self.addCleanup(lambda: [setattr(pg, n, v) for n, v in saved.items()])
        pg.REPOS = Path(self.dir.name)
        pg.after_main, pg.after_request = [], []
        self.calls, self.tables = [], {}
        pg.rest = self.rest
        # Who is a TACC account, and who may use the prover (tapis_auth asks Supabase; not here).
        access = (pg.tapis_auth.linked, pg.tapis_auth.may_prove)
        self.addCleanup(lambda: [setattr(pg.tapis_auth, n, f) for n, f in zip(("linked", "may_prove"), access)])
        self.tacc, self.approved = {"u-alice": "alice"}, {"u-alice"}
        pg.tapis_auth.linked = lambda uid, cache_seconds=60: self.tacc.get(uid)
        pg.tapis_auth.may_prove = lambda uid: uid in self.approved
        pg.create(PID)

    def rest(self, path, method="GET", body=None, prefer=""):
        self.calls.append((method, path, body))
        table = path.split("?")[0]
        if method == "POST":
            row = {"id": RID if table == "project_requests" else "job-1", **body}
            self.tables.setdefault(table, []).append(row)
            return [row]
        if method == "PATCH":
            for row in self.tables.get(table, []):
                row.update(body)
            return []
        return list(self.tables.get(table, []))

    def start(self):
        return pg.commit(PID, [{"path": "Demo/Basic.lean", "content": A}, {"path": "Demo/Main.lean", "content": B},
                               {"path": "sources/notes.md", "content": "# Notes\nLemma 1.\n"}], "Start", pg.author_of(ALICE))[0]


class Git(Base):
    def test_retry_after_the_first_commit_recovers_its_database_record_once(self):
        row = {"id": PID, "repo_ready": False, "head": None}
        self.tables["engine_projects"] = [row]
        updates = []
        def rest(path, method="GET", body=None, prefer=""):
            if method != "PATCH":
                return self.rest(path, method, body, prefer)
            updates.append(path)
            if len(updates) == 1:
                raise OSError("database unavailable")
            if "repo_ready=eq.false" in path and row["repo_ready"]:
                return []
            row.update(body)
            return [row]
        delivered = []
        with patch.object(pg, "rest", rest), patch.object(pg, "after_main", [lambda _, head: delivered.append(head)]):
            with self.assertRaisesRegex(OSError, "database unavailable"):
                pg.init(PID, ALICE)
            first = pg.rev(PID)
            self.assertTrue(first)
            self.assertIsNone(row["head"])
            self.assertEqual(pg.init(PID, ALICE), first)
            self.assertEqual(row["head"], first)
            self.assertTrue(row["repo_ready"])
            self.assertEqual(pg.init(PID, ALICE), first)
            self.assertEqual(len(pg.log(PID)), 1)
            self.assertEqual(delivered, [first])

    def test_commit_read_tree_and_log(self):
        self.assertEqual(pg.tree(PID), (None, []))
        first = self.start()
        head, entries = pg.tree(PID)
        self.assertEqual(head, first)
        self.assertEqual([e["path"] for e in entries], ["Demo/Basic.lean", "Demo/Main.lean", "sources/notes.md"])
        self.assertEqual(pg.read(PID, "Demo/Basic.lean"), A)
        second, changed = pg.commit(PID, [{"path": "Demo/Basic.lean", "content": A.replace("sorry", "trivial")},
                                          {"path": "Demo/Main.lean", "rename": "Demo/Top.lean"},
                                          {"path": "sources/notes.md", "delete": True}], "Prove a\n\nwith trivial", pg.author_of(ALICE))
        self.assertTrue(changed)
        self.assertEqual([e["path"] for e in pg.tree(PID)[1]], ["Demo/Basic.lean", "Demo/Top.lean"])
        self.assertEqual(pg.read(PID, "Demo/Top.lean"), B)
        self.assertEqual(pg.read(PID, "Demo/Basic.lean", first), A)          # the old version is still there
        history = pg.log(PID)
        self.assertEqual([(c["subject"], c["author"], c["email"]) for c in history],
                         [("Prove a", "alice", "alice@example.edu"), ("Start", "alice", "alice@example.edu")])
        self.assertEqual(history[0]["body"], "with trivial")
        self.assertEqual({(f["status"], f["path"]) for f in history[0]["files"]} >= {("M", "Demo/Basic.lean"), ("D", "sources/notes.md")}, True)
        self.assertEqual([c["subject"] for c in pg.log(PID, path="sources/notes.md")], ["Prove a", "Start"])
        again, changed = pg.commit(PID, [{"path": "Demo/Basic.lean", "content": A.replace("sorry", "trivial")}], "Nothing", pg.author_of(ALICE))
        self.assertEqual((again, changed), (second, False))

    def test_diff_and_text_files(self):
        first = self.start()
        second, _ = pg.commit(PID, [{"path": "Demo/Main.lean", "content": B + "-- more\n"}, {"path": "New.lean", "content": "x"}], "More", pg.author_of(ALICE))
        changes = pg.diff(PID, first, second)
        self.assertEqual([(c["path"], c["before"] is None) for c in changes], [("Demo/Main.lean", False), ("New.lean", True)])
        self.assertEqual(changes[0]["after"], B + "-- more\n")
        self.assertEqual(len(pg.diff(PID, None, first)), 3)
        self.assertEqual({f["path"]: f["content"] for f in pg.files(PID)[1]}["sources/notes.md"], "# Notes\nLemma 1.\n")
        self.assertEqual([f["path"] for f in pg.lean_files(PID, second)], ["Demo/Basic.lean", "Demo/Main.lean", "New.lean"])

    def test_paths_and_refs_are_checked(self):
        for path in ["../x.lean", "/etc/passwd", ".git/config", "a/.git/x", "-rf", "a//b", "a/", "", ".hidden", "x\ny"]:
            with self.assertRaises(pg.Refused):
                pg.commit(PID, [{"path": path, "content": "x"}], "bad", pg.author_of(ALICE))
        for ref in ["main..other", "--upload-pack=x", "a b", "refs/heads/x;rm"]:
            with self.assertRaises(pg.Refused):
                pg.rev(PID, ref)
        with self.assertRaises(pg.Refused):
            pg.repo("../../etc")
        self.assertIsNone(pg.rev(PID, "no-such-branch"))


class Saving(Base):
    def test_filtered_history_pins_the_project_tip_and_restore_refuses_a_later_writer(self):
        self.tables["engine_projects"] = [{"id": PID, "user_id": ALICE["id"]}]
        target = self.start()
        base = pg.save(PID, ALICE, {"changes": [{"path": "Demo/Main.lean", "content": "main v2"}]})["head"]
        history = pg.dispatch("GET", PID, ["log"], ALICE, {}, {"path": "Demo/Basic.lean"})
        self.assertEqual([entry["commit"] for entry in history["commits"]], [target])
        current = pg.save(PID, ALICE, {"changes": [{"path": "Demo/Main.lean", "content": "main v3"}]})["head"]
        with self.assertRaises(pg.Refused) as conflict:
            pg.restore(PID, ALICE, {"commit": target, "base": base})
        self.assertEqual(conflict.exception.status, 409)
        self.assertEqual(history["head"], base)
        self.assertEqual(pg.rev(PID), current)
        self.assertEqual(pg.read(PID, "Demo/Main.lean"), "main v3")
        restored = pg.restore(PID, ALICE, {"commit": target, "base": current})
        self.assertTrue(restored["changed"])
        self.assertEqual(pg.read(PID, "Demo/Main.lean"), B)
        self.assertEqual(pg.read(PID, "Demo/Main.lean", current), "main v3")

    def test_save_restores_and_conflicts(self):
        first = self.start()
        result = pg.save(PID, ALICE, {"base": first, "changes": [{"path": "Demo/Basic.lean", "content": "v2"}]})
        self.assertTrue(result["changed"])
        self.assertEqual(self.tables["engine_project_events"][-1]["type"], "commit")
        # Someone else's page, still on the first commit, edits another file: fine.
        other = pg.save(PID, ALICE, {"base": first, "changes": [{"path": "Demo/Main.lean", "content": "mine"}]})
        self.assertTrue(other["changed"])
        # ... and the same file: refused, nothing lost.
        with self.assertRaises(pg.Refused) as raised:
            pg.save(PID, ALICE, {"base": first, "changes": [{"path": "Demo/Basic.lean", "content": "clobber"}]})
        self.assertEqual(raised.exception.status, 409)
        self.assertEqual(pg.read(PID, "Demo/Basic.lean"), "v2")
        restored = pg.restore(PID, ALICE, {"commit": first})
        self.assertEqual(pg.read(PID, "Demo/Basic.lean"), A)
        self.assertEqual(pg.read(PID, "Demo/Main.lean"), B)
        self.assertEqual(len(pg.log(PID)), 4)                                  # a restore is a new commit
        self.assertEqual(restored["head"], pg.rev(PID))

    def test_a_pasted_source(self):
        self.start()
        out = pg.add_source(PID, ALICE, {"name": "my paper (v2).tex", "text": "\\section{One}"})
        self.assertEqual(out["path"], "sources/my_paper__v2_.tex")
        self.assertEqual(pg.read(PID, out["path"]), "\\section{One}")


class ProjectFileChanges(Base):
    def test_create_and_rename_refuse_occupied_paths_without_a_partial_commit(self):
        head = self.start()
        collisions = [{"path": "Demo/Main.lean", "create": True, "content": "replacement"},
                      {"path": "Demo/Basic.lean", "rename": "Demo/Main.lean"},
                      {"path": "Demo/Basic.lean/Sub.lean", "create": True, "content": "new"},
                      {"path": "Demo/Main.lean", "rename": "Demo/Basic.lean/Sub.lean"},
                      {"path": "Demo", "create": True, "content": "would replace a directory"}]
        for collision in collisions:
            with self.subTest(collision=collision):
                with self.assertRaises(pg.Refused) as error:
                    pg.save(PID, ALICE, {"base": head, "changes": [{"path": "scratch.txt", "content": "temporary"}, collision]})
                self.assertEqual(error.exception.status, 409)
                self.assertEqual(pg.rev(PID), head)
                self.assertIsNone(pg.read(PID, "scratch.txt"))
                self.assertEqual(pg.read(PID, "Demo/Main.lean"), B)

    def test_only_one_concurrent_creator_can_claim_a_new_filename(self):
        self.start()
        barrier = Barrier(2)
        def create(text):
            barrier.wait(timeout=5)
            try:
                pg.save(PID, ALICE, {"changes": [{"path": "Result.lean", "create": True, "content": text}]})
                return 200, text
            except pg.Refused as error:
                return error.status, text
        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = dict(pool.map(create, ["first", "second"]))
        self.assertEqual(set(outcomes), {200, 409})
        self.assertEqual(pg.read(PID, "Result.lean"), outcomes[200])

    def test_stale_save_checks_the_edited_path_beyond_the_tree_display_limit(self):
        first = self.start()
        path = "Demo/Main.lean"
        next_head = pg.save(PID, ALICE, {"changes": [{"path": path, "content": "newer"}]})["head"]
        with patch.object(pg, "MAX_PATHS", 1), self.assertRaises(pg.Refused) as error:
            pg.save(PID, ALICE, {"base": first, "changes": [{"path": path, "content": "stale"}]})
        self.assertEqual(error.exception.status, 409)
        self.assertEqual(pg.rev(PID), next_head)
        self.assertEqual(pg.read(PID, path), "newer")

    def test_file_read_returns_the_revision_of_the_content_even_when_main_advances(self):
        first = self.start()
        read = pg.read
        def advancing(pid, path, ref):
            content = read(pid, path, ref)
            pg.commit(pid, [{"path": path, "content": "newer"}], "Concurrent write", pg.ROBOT)
            return content
        with patch.object(pg, "HERE", Path(self.dir.name)), patch.object(pg, "project", return_value={"id": PID, "user_id": ALICE["id"]}), patch.object(pg, "read", side_effect=advancing):
            result = pg.dispatch("GET", PID, ["file"], ALICE, {}, {"path": "Demo/Main.lean"})
        self.assertEqual((result["content"], result["head"]), (B, first))
        self.assertNotEqual(pg.rev(PID), first)

    def test_a_writer_committing_between_the_conflict_check_and_index_creation_wins(self):
        base = self.start()
        commit = pg.commit
        def race(*args, **kwargs):
            commit(PID, [{"path": "Demo/Main.lean", "content": "newer"}], "Other writer", pg.ROBOT)
            return commit(*args, **kwargs)
        with patch.object(pg, "commit", side_effect=race), self.assertRaises(pg.Refused) as error:
            pg.save(PID, ALICE, {"base": base, "changes": [{"path": "Demo/Main.lean", "content": "stale"}]})
        self.assertEqual(error.exception.status, 409)
        self.assertEqual(pg.read(PID, "Demo/Main.lean"), "newer")
        self.assertEqual(len(pg.log(PID)), 2)

    def test_first_commit_race_cannot_force_update_the_new_branch(self):
        git = pg.git
        raced = False
        def race(repo, *args, **kwargs):
            nonlocal raced
            if args[0] == "update-ref" and not raced:
                raced = True
                pg.commit(PID, [{"path": "winner.txt", "content": "first"}], "Other writer", pg.ROBOT)
            return git(repo, *args, **kwargs)
        with patch.object(pg, "git", side_effect=race), self.assertRaises(pg.Refused) as error:
            pg.save(PID, ALICE, {"changes": [{"path": "other.txt", "content": "second"}]})
        self.assertEqual(error.exception.status, 409)
        self.assertEqual(pg.read(PID, "winner.txt"), "first")
        self.assertIsNone(pg.read(PID, "other.txt"))

    def test_two_writers_claiming_a_new_proof_branch_keep_the_winner(self):
        base = self.start()
        branch = "eureka/new-proof"
        git = pg.git
        def race(repo_path, *args, **kwargs):
            if args[0] == "update-ref":
                with patch.object(pg, "git", git):
                    pg.commit(PID, [{"path": "Winner.lean", "content": "theorem winner : True := trivial"}],
                              "Completed proof", pg.ROBOT, branch=branch, parent=base)
            return git(repo_path, *args, **kwargs)
        with patch.object(pg, "git", side_effect=race), self.assertRaises(pg.Refused) as error:
            pg.commit(PID, [], "Start the thread", pg.ROBOT, branch=branch, parent=base)
        self.assertEqual(error.exception.status, 409)
        self.assertEqual(pg.read(PID, "Winner.lean", branch), "theorem winner : True := trivial")
        self.assertEqual(pg.rev(PID), base)

    def test_listed_paths_and_file_contents_are_from_one_revision(self):
        first = self.start()
        files = pg.files
        def advancing(pid, ref):
            response = files(pid, ref)
            pg.commit(pid, [{"path": "Later.lean", "content": "later"}], "Other writer", pg.ROBOT)
            return response
        with patch.object(pg, "HERE", Path(self.dir.name)), patch.object(pg, "project", return_value={"id": PID, "user_id": ALICE["id"]}), patch.object(pg, "files", side_effect=advancing):
            result = pg.dispatch("GET", PID, ["files"], ALICE, {}, {})
        self.assertEqual(result["head"], first)
        self.assertEqual({f["path"] for f in result["paths"]}, {f["path"] for f in result["files"]})
        self.assertNotIn("Later.lean", [f["path"] for f in result["paths"]])

    def test_renaming_an_edited_file_creates_one_commit_and_preserves_old_history(self):
        first = self.start()
        renamed = "Demo/Renamed.lean"
        result = pg.save(PID, ALICE, {"base": first, "changes": [{"path": "Demo/Basic.lean", "rename": renamed},
            {"path": renamed, "content": "updated"}]})
        self.assertTrue(result["changed"])
        self.assertEqual(pg.read(PID, renamed), "updated")
        self.assertEqual(pg.read(PID, "Demo/Basic.lean", first), A)
        self.assertIsNone(pg.read(PID, "Demo/Basic.lean"))
        self.assertEqual(len(pg.log(PID)), 2)


class RepositoryRecovery(Base):
    def setUp(self):
        super().setUp()
        self.enterContext(patch.object(pg, "HERE", Path(self.dir.name)))
        self.enterContext(patch.dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1"))
        self.tables["engine_projects"] = [{"id": PID, "user_id": ALICE["id"], "is_public": False}]

    def test_restoring_an_imported_version_reproduces_its_exact_tree_and_keeps_later_history(self):
        self.start()
        checkout = Path(self.dir.name) / "import"
        subprocess.run(["git", "clone", "-q", str(pg.repo(PID)), checkout], check=True)
        (checkout / "diagram.png").write_bytes(b"\x89PNG\r\n\x1a\n" + bytes(range(256)))
        (checkout / "large.md").write_text("notes" * 200)
        script = checkout / "build.sh"
        script.write_text("#!/bin/sh\nexit 0\n")
        script.chmod(0o755)
        def local_git(*args):
            return subprocess.check_output(["git", "-C", str(checkout), *args])
        local_git("add", ".")
        local_git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Imported assets")
        local_git("push", "-q", "origin", "HEAD")
        original = pg.rev(PID)
        current = pg.save(PID, ALICE, {"changes": [{"path": "Demo/Main.lean", "content": "def replaced := 2"},
                                                   {"path": "later.md", "content": "written later"}]})["head"]
        def restore():
            return pg.dispatch("POST", PID, ["restore"], ALICE, {"commit": original}, {})
        with patch.multiple(pg, MAX_PATHS=3, MAX_TREE=60, MAX_FILE=50):
            result = restore()
            self.assertTrue(result["changed"])
            head = result["head"]
            def git(*args):
                return pg.git(pg.repo(PID), *args)
            self.assertEqual(git("rev-parse", head + "^{tree}"), git("rev-parse", original + "^{tree}"))
            self.assertEqual(git("rev-parse", head + "^").decode().strip(), current)
            self.assertEqual(git("show", head + ":diagram.png"), (checkout / "diagram.png").read_bytes())
            self.assertTrue(git("ls-tree", head, "build.sh").startswith(b"100755"))
            self.assertIsNone(pg.read(PID, "later.md", head))
            self.assertEqual(pg.read(PID, "later.md", current), "written later")
            self.assertEqual(restore(), {"head": head, "changed": False})
        events = [row for row in self.tables["engine_project_events"] if row["type"] == "restored"]
        self.assertEqual([row["payload"] for row in events], [{"commit": head, "to": original}])

    def test_incremental_backup_restores_the_proof_written_by_a_separate_worker(self):
        original = self.start()
        main, _ = pg.commit(PID, [{"path": "notes.md", "content": "current"}], "More notes", pg.author_of(ALICE))
        branch = "eureka/proof"
        proof = B.replace("sorry", "trivial")
        job = {"workflow": "autoprove", "request_id": RID, "spec": {"project": PID, "branch": branch, "commit": original}}
        with patch.object(pg, "BACKUP_BUCKET", "fixture-backups"), patch.object(pg, "storage") as upload:
            self.assertEqual(pg.backup_round(), (1, 0))
            self.assertEqual(pg.backup_round(), (0, 0))
            # worker.py imports its own copy of project_git. Only the repositories are shared.
            worker = """import json, sys
import project_git as pg
job, files = json.load(sys.stdin)
pg.rest = lambda *args, **kwargs: []
pg.auto_accept = lambda *args: False
pg.job_done(job, "verified", files, "Verified the original statement.")
"""
            subprocess.run([sys.executable, "-c", worker], cwd=Path(pg.__file__).parent,
                           env={**os.environ, "REPOS": str(pg.REPOS)}, check=True, timeout=20,
                           input=json.dumps([job, [{"path": "Demo/Main.lean", "content": proof}]]), text=True)
            candidate = pg.rev(PID, branch)
            self.assertIsNotNone(candidate)
            self.assertEqual(pg.backup_round(), (1, 0))
            self.assertEqual(pg.backup_round(), (0, 0))
            self.assertEqual(upload.call_count, 2)
        method, path, payload, headers = upload.call_args.args
        self.assertEqual((method, path, headers["x-upsert"]), ("POST", f"object/fixture-backups/{PID}.bundle", "true"))
        bundle = Path(self.dir.name) / "snapshot.bundle"
        bundle.write_bytes(payload)
        restored = Path(self.dir.name) / "restored.git"
        subprocess.run(["git", "clone", "--mirror", "-q", str(bundle), str(restored)], check=True)
        for ref, expected in [(pg.MAIN, main), (branch, candidate)]:
            self.assertEqual(pg.git(restored, "rev-parse", ref).decode().strip(), expected)
            self.assertEqual(pg.git(restored, "rev-parse", ref + "^").decode().strip(), original)
            self.assertEqual(pg.git(restored, "ls-tree", "-r", ref), pg.git(pg.repo(PID), "ls-tree", "-r", ref))
        self.assertEqual(pg.git(restored, "show", branch + ":Demo/Main.lean").decode(), proof)

    def test_refs_created_during_upload_including_two_names_for_one_commit_are_backed_up_next_round(self):
        initial = self.start()
        bundle_heads = []
        def upload(method, path, data, headers):
            bundle = Path(self.dir.name) / "uploaded.bundle"
            bundle.write_bytes(data)
            bundle_heads.append(pg.git(pg.repo(PID), "bundle", "list-heads", str(bundle)).decode())
            if len(bundle_heads) == 1:
                pg.git(pg.repo(PID), "update-ref", "refs/heads/eureka/review", initial)
                pg.git(pg.repo(PID), "update-ref", "refs/tags/proof", initial)
        with patch.object(pg, "storage", side_effect=upload):
            self.assertEqual(pg.backup_round(), (1, 0))
            self.assertEqual(pg.backup_round(), (1, 0))
            self.assertEqual(pg.backup_round(), (0, 0))
        for ref in ("refs/heads/eureka/review", "refs/tags/proof"):
            self.assertNotIn(ref, bundle_heads[0])
            self.assertIn(initial + " " + ref, bundle_heads[1])

    def test_overlapping_uploads_finish_in_order_while_the_editor_can_still_commit(self):
        import fcntl
        original = self.start()
        uploading, release, waiting = Event(), Event(), Event()
        delivered = []
        real_flock = fcntl.flock

        def upload(method, path, data, headers):
            if not uploading.is_set():
                uploading.set()
                self.assertTrue(release.wait(10), "First upload was never released")
            bundle = Path(self.dir.name) / "completed.bundle"
            bundle.write_bytes(data)
            delivered.append(pg.git(pg.repo(PID), "bundle", "list-heads", str(bundle), "refs/heads/main"))

        def observe_lock(file, mode):
            if uploading.is_set():
                waiting.set()
            return real_flock(file, mode)

        with patch.object(pg, "storage", side_effect=upload), patch.object(fcntl, "flock", side_effect=observe_lock), \
             ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(pg.backup_round)
            try:
                self.assertTrue(uploading.wait(10), "First backup did not reach storage")
                latest = pg.save(PID, ALICE, {"changes": [{"path": "note.md", "content": "edit during upload"}]})["head"]
                second = pool.submit(pg.backup_round)
                self.assertTrue(waiting.wait(10), "Second backup did not reach the active upload")
            finally:
                release.set()
            self.assertEqual(first.result(timeout=10), (1, 0))
            self.assertEqual(second.result(timeout=10), (1, 0))
            self.assertEqual(pg.backup_round(), (0, 0))
        self.assertEqual(delivered, [(sha + " refs/heads/main\n").encode() for sha in (original, latest)])

    def test_backup_and_fetch_commands_round_trip_the_bundle_and_report_upload_failure(self):
        head = self.start()
        objects = {}
        class Storage(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                value = self.rfile.read(int(self.headers["Content-Length"]))
                if self.server.unavailable:
                    self.send_error(503)
                    return
                objects[self.path] = value
                self.send_response(200)
                self.end_headers()

            def do_GET(self):
                if self.path not in objects:
                    self.send_error(404)
                    return
                self.send_response(200)
                self.end_headers()
                self.wfile.write(objects[self.path])

        with ThreadingHTTPServer(("127.0.0.1", 0), Storage) as server:
            server.unavailable = True
            thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05})
            thread.start()
            try:
                key = Path(self.dir.name) / "key"
                key.write_text("local-test-storage")
                bundle = Path(self.dir.name) / "from-storage.bundle"
                env = {**os.environ, "SUPABASE_URL": f"http://127.0.0.1:{server.server_port}",
                       "SUPABASE_SERVICE_KEY_FILE": str(key), "REPOS": str(pg.REPOS), "BACKUP_BUCKET": "test-backups"}
                def run(*args):
                    return subprocess.run([sys.executable, pg.__file__, *args], capture_output=True, text=True, env=env, timeout=15)
                unavailable = run("backup")
                self.assertEqual(unavailable.returncode, 1, unavailable.stderr)
                self.assertIn("copied 0, failed 1", unavailable.stdout)
                server.unavailable = False
                copied = run("backup")
                self.assertEqual(copied.returncode, 0, copied.stderr)
                self.assertIn("copied 1, failed 0", copied.stdout)
                fetched = run("fetch-backup", PID, bundle)
                self.assertEqual(fetched.returncode, 0, fetched.stderr)
                self.assertEqual(bundle.read_bytes(), objects[f"/storage/v1/object/test-backups/{PID}.bundle"])
            finally:
                server.shutdown()
                thread.join()
        restored = Path(self.dir.name) / "from-storage.git"
        subprocess.run(["git", "clone", "--bare", "-q", bundle, restored], check=True)
        self.assertEqual(pg.git(restored, "rev-parse", "main").decode().strip(), head)


class Requests(Base):
    def ask(self, **body):
        self.start()
        return pg.ask(PID, {"id": PID, "name": "Demo"}, ALICE, {"workflow": "autoprove", "theorems": ["a"], **body})

    def test_an_account_not_approved_for_the_prover_queues_nothing(self):
        self.approved.clear()
        with self.assertRaises(pg.Refused) as refused:
            self.ask()
        self.assertEqual(refused.exception.status, 403)
        self.assertNotIn("jobs", self.tables)

    def test_a_request_queues_a_job_on_the_commit_it_saw(self):
        head = self.start()
        row = pg.ask(PID, {"id": PID, "name": "Demo"}, ALICE, {
            "workflow": "autoprove", "theorems": ["a", "bad name"], "prompt": "use simp",
            "scope": {"kind": "declaration", "path": "Demo/Basic.lean", "name": "a"}})
        job = self.tables["jobs"][0]
        self.assertEqual((job["project_id"], job["request_id"], job["theorems"], job["user_id"]), (PID, RID, ["a"], "u-alice"))
        self.assertEqual(job["spec"]["commit"], head)
        self.assertEqual(job["spec"]["branch"], row["branch"])
        self.assertTrue(row["branch"].startswith("eureka/"))
        self.assertIn("declaration `a` in Demo/Basic.lean", job["spec"]["prompt"])
        self.assertIn("use simp", job["spec"]["prompt"])
        inputs = pg.job_inputs(job)
        self.assertEqual([f["path"] for f in inputs["spec"]["files"]], ["Demo/Basic.lean", "Demo/Main.lean"])
        self.assertEqual(inputs["spec"]["primary"], "Demo/Basic.lean")
        self.assertNotIn("paper", inputs["spec"])

    def test_formalizing_a_passage_gives_the_agent_the_source(self):
        self.start()
        pg.ask(PID, {"id": PID, "name": "Demo"}, ALICE, {"workflow": "formalize", "scope": {
            "kind": "selection", "path": "Demo/Main.lean", "from_line": 3, "to_line": 3,
            "source": {"path": "sources/notes.md", "quote": "Lemma 1.", "label": "Lemma 1"}}})
        job = self.tables["jobs"][0]
        self.assertIn("The passage to formalize, from sources/notes.md (Lemma 1):\nLemma 1.", job["spec"]["prompt"])
        self.assertIn("line 3 (1-based) of Demo/Main.lean", job["spec"]["prompt"])
        self.assertEqual(pg.job_inputs(job)["spec"]["paper"], {"text": "# Notes\nLemma 1.\n", "name": "sources/notes.md"})

    def test_result_becomes_a_suggestion_then_a_commit(self):
        row = self.ask()
        job = {**self.tables["jobs"][0], "request_id": RID}
        proved = A.replace("sorry", "trivial")
        # Meanwhile the user keeps editing another file on main.
        pg.save(PID, ALICE, {"changes": [{"path": "Demo/Main.lean", "content": B + "-- edited\n"}]})
        pg.job_done(job, "verified", [{"path": "Demo/Basic.lean", "content": proved}, {"path": "Demo/Main.lean", "content": B}], "a by trivial")
        request = self.tables["project_requests"][0]
        self.assertEqual((request["status"], request["verified"], request["report"]), ("suggested", True, "a by trivial"))
        self.assertEqual(pg.rev(PID, row["branch"]), request["result_commit"])
        self.assertEqual(pg.read(PID, "Demo/Basic.lean"), A)                    # main is untouched
        out = pg.suggestion(PID, RID)
        self.assertEqual([(f["path"], f["moved"]) for f in out["files"]], [("Demo/Basic.lean", False)])   # only what the run changed
        self.assertEqual((out["files"][0]["before"], out["files"][0]["after"]), (A, proved))
        done = pg.resolve(PID, ALICE, RID, "accept", {"files": {"Demo/Basic.lean": proved}, "whole": True})
        self.assertEqual(done["status"], "accepted")
        self.assertEqual(pg.read(PID, "Demo/Basic.lean"), proved)
        self.assertEqual(pg.read(PID, "Demo/Main.lean"), B + "-- edited\n")     # the user's own edit survives
        self.assertIn("[checked by Lean]", pg.log(PID)[0]["subject"])
        self.assertEqual(request["accepted_commit"], done["head"])

    def test_accept_preserves_a_newer_edit_to_a_reviewed_file(self):
        self.ask()
        job = self.tables["jobs"][0]
        path = "Demo/Basic.lean"
        candidate = A.replace("sorry", "trivial")
        pg.job_done(job, "verified", [{"path": path, "content": candidate}], None)
        review = pg.suggestion(PID, RID)
        later = pg.save(PID, ALICE, {"changes": [{"path": path, "content": A + "-- saved later\n"}]})["head"]
        with self.assertRaises(pg.Refused) as conflict:
            pg.resolve(PID, ALICE, RID, "accept", {"files": {path: candidate}, "whole": True, "base": review["head"]})
        self.assertEqual(conflict.exception.status, 409)
        self.assertEqual(pg.rev(PID), later)
        self.assertEqual(self.tables["project_requests"][0]["status"], "suggested")
        self.assertEqual(pg.read(PID, path), A + "-- saved later\n")
        fresh = pg.suggestion(PID, RID)
        self.assertTrue(fresh["files"][0]["moved"])
        pg.resolve(PID, ALICE, RID, "accept", {"files": {path: candidate}, "base": fresh["head"], "whole": True})
        self.assertEqual(pg.read(PID, path), candidate)

    def test_partial_review_does_not_inherit_the_verified_result_when_a_file_is_missing(self):
        self.ask()
        job = self.tables["jobs"][0]
        outputs = [{"path": name, "content": text.replace("sorry", "trivial")}
                   for name, text in (("Demo/Basic.lean", A), ("Demo/Main.lean", B))]
        pg.job_done(job, "verified", outputs, None)
        review = pg.suggestion(PID, RID)
        with patch.object(pg, "MAX_PATHS", 1):
            self.assertEqual({f["path"] for f in pg.suggestion(PID, RID)["files"]}, {f["path"] for f in outputs})
            pg.resolve(PID, ALICE, RID, "accept", {"files": {outputs[0]["path"]: outputs[0]["content"]},
                                                   "whole": True, "base": review["head"]})
        self.assertEqual(pg.read(PID, "Demo/Main.lean"), B)
        entry = pg.log(PID)[0]
        self.assertIn("(in part)", entry["subject"])
        self.assertNotIn("[checked by Lean]", entry["subject"])
        self.assertEqual(len(pg.git(pg.repo(PID), "rev-list", "--parents", "-1", entry["commit"]).split()), 2)
        event = self.tables["engine_project_events"][-1]
        self.assertFalse(event["payload"]["verified"])

    def test_automatic_review_detects_a_changed_file_beyond_the_browser_listing(self):
        self.ask()
        self.tables["engine_projects"] = [{"id": PID, "auto_accept": True}]
        job = self.tables["jobs"][0]
        path = "Demo/Main.lean"
        candidate = B.replace("sorry", "trivial")
        saved = pg.save(PID, ALICE, {"changes": [{"path": path, "content": B + "-- collaborator\n"}]})["head"]
        with patch.object(pg, "MAX_PATHS", 1):
            pg.job_done(job, "verified", [{"path": path, "content": candidate}], None)
        self.assertEqual(pg.rev(PID), saved)
        self.assertEqual(pg.read(PID, path), B + "-- collaborator\n")
        self.assertEqual(self.tables["project_requests"][0]["status"], "suggested")

    def test_follow_ups_build_on_the_thread_branch(self):
        row = self.ask()
        job = {**self.tables["jobs"][0], "request_id": RID}
        pg.job_done(job, "reported", [{"path": "Demo/Basic.lean", "content": "step one"}], "half way")
        first = pg.rev(PID, row["branch"])
        self.tables["project_requests"][0].update(branch=row["branch"])
        pg.ask(PID, {"id": PID, "name": "Demo"}, ALICE, {"workflow": "autoprove", "theorems": ["a"], "parent_id": RID, "prompt": "now finish it"})
        follow = self.tables["jobs"][1]
        self.assertEqual((follow["spec"]["commit"], follow["spec"]["branch"]), (first, row["branch"]))
        self.assertEqual(pg.job_inputs(follow)["spec"]["files"][0]["content"], "step one")
        pg.job_done({**follow, "request_id": RID}, "verified", [{"path": "Demo/Basic.lean", "content": "step two"}], None)
        self.assertEqual(pg.git(pg.repo(PID), "rev-parse", pg.rev(PID, row["branch"]) + "^").decode().strip(), first)

    def test_a_run_that_changed_nothing(self):
        self.ask()
        job = {**self.tables["jobs"][0], "request_id": RID}
        pg.job_done(job, "reported", [{"path": "Demo/Basic.lean", "content": A}], "Reviewed: one sorry left.")
        self.assertEqual(self.tables["project_requests"][0]["status"], "reported")
        pg.job_done(job, "failed", [], None)
        self.assertEqual(self.tables["project_requests"][0]["status"], "failed")

    def test_a_file_that_cannot_be_a_module_is_refused_with_the_fix(self):
        self.start()
        pg.commit(PID, [{"path": "Stoch-Bench q1.lean", "content": A}], "add", pg.author_of(ALICE))
        with self.assertRaises(pg.Refused) as raised:
            pg.ask(PID, {"id": PID, "name": "Demo"}, ALICE, {"workflow": "autoprove", "theorems": ["a"],
                                                               "scope": {"kind": "file", "path": "Stoch-Bench q1.lean"}})
        self.assertIn("Rename it to Stoch_Bench_q1.lean", str(raised.exception))
        self.assertNotIn("jobs", self.tables)                                    # nothing was queued

    def test_an_import_nothing_provides_is_refused_with_the_fix(self):
        self.start()
        pg.commit(PID, [{"path": "Demo/Uses.lean", "content": "import Mathlib\nimport Leanproj.Basic\nimport Demo.Basic\n\ntheorem c : True := by\n  sorry\n"}], "add", pg.author_of(ALICE))
        with self.assertRaises(pg.Refused) as raised:
            pg.ask(PID, {"id": PID, "name": "Demo"}, ALICE, {"workflow": "autoprove", "theorems": ["c"],
                                                               "scope": {"kind": "declaration", "path": "Demo/Uses.lean", "name": "c"}})
        message = str(raised.exception)
        self.assertIn("imports Leanproj.Basic", message)
        self.assertNotIn("Demo.Basic,", message)                                 # the project's own module is fine
        self.assertIn("Leanproj/Basic.lean", message)

    def test_reject(self):
        self.ask()
        self.assertEqual(pg.resolve(PID, ALICE, RID, "reject", {})["status"], "rejected")
        self.assertEqual(self.tables["project_requests"][0]["status"], "rejected")


class Roles(Base):
    def test_owner_member_public_and_stranger(self):
        proj = {"id": PID, "user_id": "u-alice", "is_public": False}
        self.assertEqual(pg.role_in(proj, ALICE), "owner")
        self.assertIsNone(pg.role_in(proj, {"id": "u-bob", "email": "bob@example.edu"}))
        self.assertIsNone(pg.role_in(proj, None))
        self.tables["engine_project_members"] = [{"role": "viewer"}]
        self.assertEqual(pg.role_in(proj, {"id": "u-bob", "email": "bob@example.edu"}), "viewer")
        self.assertEqual(pg.role_in({**proj, "is_public": True}, None), "public")

    def test_readers_cannot_write(self):
        self.start()
        saved = (pg.project, pg.role_in)
        self.addCleanup(lambda: [setattr(pg, "project", saved[0]), setattr(pg, "role_in", saved[1])])
        pg.project = lambda pid: {"id": pid, "user_id": "x", "name": "Demo", "is_public": True}
        for role, user in [("viewer", ALICE), ("public", None), ("public", ALICE)]:
            pg.role_in = lambda proj, u, role=role: role
            self.assertEqual(len(pg.dispatch("GET", PID, ["tree"], user, {}, {})["files"]), 3)
            with self.assertRaises(pg.Refused) as raised:
                pg.dispatch("POST", PID, ["commit"], user, {"changes": [{"path": "X.lean", "content": "x"}]}, {})
            self.assertIn(raised.exception.status, (401, 403))
        pg.role_in = lambda proj, u: None
        with self.assertRaises(pg.Refused):
            pg.dispatch("GET", PID, ["files"], ALICE, {}, {})


if __name__ == "__main__":
    unittest.main()
