"""Exercise worker restarts on the files left by the controller and verifier."""
from contextlib import ExitStack
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import worker

FILES = {"Main.lean": "import Helper\r\ntheorem demo : True := helper\r\n",
         "Helper.lean": "theorem helper : True := trivial\n"}


class WorkerRecovery(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.base = self.root / "runs/job/first"
        self.out = self.base / "run"
        pool = self.out / "store/pool-proof"
        artifacts = pool / "attempts/attempt-0"
        artifacts.mkdir(parents=True)
        (pool / "source").mkdir()
        self.candidate = artifacts / "candidate"
        self.candidate.mkdir()
        for name, content in FILES.items():
            (self.candidate / name).write_bytes(content.encode())
        events = [{"event": "attempt_start", "attempt": "attempt-0", "artifacts": str(artifacts)},
                  {"event": "submit", "attempt": "attempt-0"}]
        (self.out / "trace.jsonl").write_text("".join(json.dumps(row) + "\n" for row in events))
        (self.out / "pid").write_text("1000000000\n")
        self.recheck = self.base / "recheck-attempt-0"
        self.job = {"id": "job", "price": None}
        stack.enter_context(patch.object(worker, "HERE", self.root))
        stack.enter_context(patch.object(worker, "BUILD_CACHE_DIR", self.root / "caches"))
        self.rest = stack.enter_context(patch.object(worker, "rest", return_value=[]))
        self.run = stack.enter_context(patch.object(worker.subprocess, "run"))

    def published(self, folder):
        pool = folder / "store/pool-verified"
        project = pool / "results/target/winner/project"
        project.mkdir(parents=True)
        (project / "proof-files.json").write_text(json.dumps(list(FILES)))
        for name, content in FILES.items():
            (project / name).write_bytes(content.encode())
        return project

    def resume(self):
        self.rest.reset_mock()
        worker.resume(self.job)
        writes = [c.args[3] for c in self.rest.call_args_list if c.args[:2] == ("jobs", "PATCH")]
        terminal, = [row for row in writes if "finished_at" in row]
        return terminal

    def assert_delivered(self, row):
        self.assertEqual(row["status"], "verified")
        self.assertEqual(row["proof"], FILES["Main.lean"])
        self.assertEqual(row["result_files"], [{"path": k, "content": v} for k, v in FILES.items()])

    def test_recovers_a_published_legacy_recheck_without_a_stop_marker_or_candidate(self):
        self.published(self.recheck)
        self.candidate.rename(self.base / "removed-candidate")
        self.assert_delivered(self.resume())
        self.run.assert_not_called()

    def test_an_already_published_attempt_takes_precedence_over_an_earlier_pending_one(self):
        trace = self.out / "trace.jsonl"
        original = trace.read_text()
        trace.write_text(original.replace("attempt-0", "attempt-1") + original)
        self.published(self.base / "recheck-attempt-1")
        self.job["cancel_requested_at"] = "2026-12-05T12:00:00Z"
        self.run.side_effect = AssertionError("another attempt already has a published proof")
        self.assert_delivered(self.resume())
        self.run.assert_not_called()

    def test_an_unverified_submission_on_an_ordinary_exit_stays_failed(self):
        row = self.resume()
        self.assertEqual(row["status"], "failed")
        self.assertIsNone(row["proof"])
        self.run.assert_not_called()

    def test_legacy_process_lookup_ignores_vanished_processes_and_other_jobs(self):
        cmdline = self.root / "cmdline"
        commands = ([str(worker.EUREKA / "scripts/reverify.sh"), "source", str(self.recheck)],
                    ["/bin/harness", "--store", str(self.recheck / "store")])
        with patch.object(Path, "glob", return_value=[self.root / "gone", cmdline]):
            for args in commands:
                cmdline.write_bytes(b"\0".join(arg.encode() for arg in args) + b"\0")
                self.assertTrue(worker.legacy_verifier_running(self.recheck))
                self.assertFalse(worker.legacy_verifier_running(self.base / "another-job"))

    def test_replacement_collects_a_legacy_proof_that_finishes_while_it_waits(self):
        self.job["cancel_requested_at"] = "2026-12-05T12:00:00Z"
        with (patch.object(worker, "legacy_verifier_running", side_effect=[True, False]),
              patch.object(worker.time, "sleep", side_effect=lambda _: self.published(self.recheck)) as sleep):
            self.assert_delivered(self.resume())
        sleep.assert_called_once_with(1)
        self.run.assert_not_called()

    def test_damaged_receipts_and_missing_submissions_leave_the_proof_unpublished(self):
        receipt = self.recheck / "store/pool-1/attempts/reverification/result.json"
        receipt.parent.mkdir(parents=True)
        for body in ("{", "null", '{"status":"pending"}'):
            receipt.write_text(body)
            self.assertEqual(worker.saved_recheck(self.recheck), (None, False))
        trace = {"submitted": ["attempt-0", "attempt-1"],
                 "agents": {"attempt-1": {"artifacts": str(self.root / "missing")}}}
        self.assertIsNone(worker.reverify(self.job, self.out, trace))
        self.run.assert_not_called()

    def test_cancelled_row_revalidates_once_and_delivers_the_exact_project(self):
        self.job["cancel_requested_at"] = "2026-12-05T12:00:00Z"
        def verify(command, **kwargs):
            self.assertEqual(command[2], self.candidate)
            self.published(command[3])
        self.run.side_effect = verify
        for _ in range(2):
            row = self.resume()
            self.assert_delivered(row)
            self.assertIn("stopped by you", row["log"])
        self.run.assert_called_once()

    def test_timeout_survives_a_crash_between_the_stop_and_the_final_write(self):
        self.job["started_at"] = "2000-01-01T00:00:00+00:00"
        def crash_on_stop(command, **kwargs):
            self.assertEqual(command[0].name, "stop.sh")
            raise SystemExit("worker shutdown")
        self.run.side_effect = crash_on_stop
        with patch.object(worker, "alive", return_value=True), self.assertRaises(SystemExit):
            worker.wait(self.job, self.out)
        self.run.reset_mock()
        self.run.side_effect = subprocess.TimeoutExpired("reverify.sh", 2400)
        row = self.resume()
        self.assertEqual(row["status"], "failed")
        self.assertIn(f"stopped after {worker.JOB_TIMEOUT // 60} minutes", row["log"])
        self.assertIsNone(row["proof"])
        self.run.assert_called_once()

    def test_unwritable_stop_record_still_stops_the_controller(self):
        self.job["cancel_requested_at"] = "2026-12-05T12:00:00Z"
        (self.out / "trace.jsonl").write_text("")
        with patch.object(worker, "write_private", side_effect=OSError("full disk")), \
                patch.object(worker, "alive", side_effect=[True, False]):
            row = self.resume()
        self.assertEqual(row["status"], "cancelled")
        self.assertEqual(self.run.call_args.args[0], [worker.EUREKA / "scripts/stop.sh", self.out])

    def test_damaged_stop_record_keeps_the_cancellation_on_the_job(self):
        self.job["cancel_requested_at"] = "2026-12-05T12:00:00Z"
        (self.out / "trace.jsonl").write_text("")
        for content in ("{", '{"reason": 0, "cancelled": false}'):
            with self.subTest(content=content):
                (self.base / "stop.json").write_text(content)
                row = self.resume()
                self.assertEqual(row["status"], "cancelled")
                self.assertIn("stopped by you", row["log"])
        self.run.assert_not_called()

    def test_completed_rejection_is_terminal_across_a_restart(self):
        self.job["cancel_requested_at"] = "2026-12-05T12:00:00Z"
        def reject(command, **kwargs):
            result = command[3] / "store/pool-proof/attempts/reverification/result.json"
            result.parent.mkdir(parents=True)
            result.write_text(json.dumps({"status": "rejected", "detail": "Lean rejected the candidate"}))
        self.run.side_effect = reject
        for _ in range(2):
            row = self.resume()
            self.assertEqual(row["status"], "cancelled")
            self.assertIsNone(row["proof"])
        self.run.assert_called_once()

    def test_retries_an_interrupted_recheck_without_publishing_a_partial_project(self):
        self.job["cancel_requested_at"] = "2026-12-05T12:00:00Z"
        destinations = []
        def verify(command, **kwargs):
            target = command[3]
            destinations.append(target)
            project = self.published(target)
            if len(destinations) == 1:
                (project / "Helper.lean").unlink()
                raise SystemExit("worker shutdown")
        self.run.side_effect = verify
        with self.assertRaises(SystemExit):
            self.resume()
        self.assert_delivered(self.resume())
        self.assert_delivered(self.resume())
        self.assertEqual(len(set(destinations)), 2)
        self.assertTrue(destinations[0].is_dir())
        self.assertEqual(self.run.call_count, 2)

    def test_replacement_waits_for_the_verifier_that_outlived_its_worker(self):
        import fcntl
        from concurrent.futures import ThreadPoolExecutor
        from threading import Event

        self.job["cancel_requested_at"] = "2026-12-05T12:00:00Z"
        with ExitStack() as cleanup:
            def spawn_then_crash(command, **kwargs):
                nonlocal child
                child = subprocess.Popen([sys.executable, "-c", "import sys; sys.stdin.buffer.read(1)"],
                                         stdin=subprocess.PIPE, pass_fds=kwargs.get("pass_fds", ()))
                cleanup.callback(child.wait, timeout=5)
                cleanup.callback(child.stdin.close)
                raise SystemExit("worker shutdown")

            child = None
            self.run.side_effect = spawn_then_crash
            with self.assertRaises(SystemExit):
                self.resume()
            with (self.base / "recheck-attempt-0.lock").open("a") as other:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.run.side_effect = AssertionError("overlapping verifier")
            waiting = Event()
            real_flock = fcntl.flock
            def observe_lock(fd, mode):
                waiting.set()
                return real_flock(fd, mode)

            with ThreadPoolExecutor(max_workers=1) as executor, patch("fcntl.flock", side_effect=observe_lock):
                resumed = executor.submit(self.resume)
                try:
                    self.assertTrue(waiting.wait(5))
                    self.published(self.recheck)
                finally:
                    child.stdin.close()
                    child.wait(timeout=5)
                self.assert_delivered(resumed.result(timeout=5))
            self.run.assert_called_once()

    @unittest.skipUnless(Path("/proc/self/cmdline").exists(), "Linux process command lines")
    def test_legacy_verifier_detection_matches_this_job_and_tracks_process_exit(self):
        with patch.object(worker, "EUREKA", self.root):
            script = self.root / "scripts/reverify.sh"
            script.parent.mkdir()
            hold = "echo ready; read gate"
            script.write_text(hold + "\n")
            # Old runs have no inherited lock. The wrapper and its native child may each
            # be the only surviving process, and another job must never hold up this one.
            for argv in (["sh", str(script), "source", "candidate", str(self.recheck)],
                         ["harness", "-c", hold, "harness", "--store", str(self.recheck / "store")]):
                with self.subTest(argv=argv), subprocess.Popen(argv, executable="/bin/sh", stdin=subprocess.PIPE,
                                                                stdout=subprocess.PIPE) as process:
                    try:
                        self.assertEqual(process.stdout.readline(), b"ready\n")
                        self.assertTrue(worker.legacy_verifier_running(self.recheck))
                        self.assertFalse(worker.legacy_verifier_running(self.base / "other-job"))
                    finally:
                        process.communicate(b"release\n", timeout=5)
            self.assertFalse(worker.legacy_verifier_running(self.recheck))
