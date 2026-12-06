"""Exercise the worker's polling, job claims and recovery without a model or database."""
from contextlib import redirect_stdout
import io
import runpy
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
from urllib.parse import parse_qs

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import worker


class Dispatch(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(worker.backend, active="local"))
        self.enterContext(patch.object(worker, "local_jobs", set()))
        self.enterContext(patch.object(worker, "LOCAL_JOBS", 1))
        self.api = self.enterContext(patch.object(worker, "api"))
        self.keys = self.enterContext(patch.object(worker, "usable_keys", return_value={}))
        self.approval = self.enterContext(patch.object(worker.tapis_auth, "may_prove", return_value=True))
        self.shared = self.enterContext(patch.object(worker, "shared_usable", return_value=False))
        self.credit = self.enterContext(patch.object(worker, "has_credit", return_value=False))

    def test_offline_or_full_workers_process_cancellations_without_loading_keys(self):
        for pool, free, local_jobs in [(None, True, set()), ("local", True, {"running"}), ("tapis", False, set())]:
            with self.subTest(pool=pool, free=free):
                worker.backend["active"] = pool
                worker.local_jobs.clear()
                worker.local_jobs.update(local_jobs)
                self.api.reset_mock()
                self.assertIsNone(worker.claim(True, has_slot=free))
                self.api.assert_called_once()
                method, query, body = self.api.call_args.args
                self.assertEqual((method, body["status"]), ("PATCH", "cancelled"))
                self.assertIn("status=eq.queued", query)
                self.assertIn("cancel_requested_at=not.is.null", query)
                self.assertIn("finished_at", body)
        self.keys.assert_not_called()
        self.approval.assert_not_called()

    def test_lookup_failure_and_competing_claim_do_not_prevent_the_next_ready_job(self):
        candidates = [{"user_id": name, "id": str(i)} for i, name in enumerate(("unreachable", "revoked", "raced", "ready"))]
        self.enterContext(patch.object(worker, "queued_candidates", return_value=candidates))
        self.approval.side_effect = [OSError("service temporarily unavailable"), False, True, True]
        self.api.side_effect = [[], [], [], [{**candidates[-1], "pool": "local", "lean": "source"}]]
        self.shared.return_value = True
        self.credit.side_effect = [False, True]
        with redirect_stdout(io.StringIO()):
            job = worker.claim(False, {"raced": {"use_when": "always"}})
        self.assertEqual(job["id"], "3")
        self.assertEqual(job["route"], (worker.SHARED, None))
        self.assertEqual(job["lean"], "source")
        self.assertEqual(worker.local_jobs, {"3"})
        refused, raced, winner = self.api.call_args_list[1:]
        for write in (refused, raced, winner):
            self.assertIn("status=eq.queued&cancel_requested_at=is.null", write.args[1])
        self.assertEqual(refused.args[2]["status"], "failed")
        self.assertEqual(raced.args[2]["pool"], "local")
        self.assertEqual(winner.args[2]["pool"], "local")
        self.assertEqual([c.args[0] for c in self.credit.call_args_list], ["raced", "ready"])

    def test_unroutable_jobs_stay_queued_and_an_outage_during_approval_defers_the_claim(self):
        candidates = [{"user_id": name, "id": str(i)} for i, name in enumerate(("waiting", "ready"))]
        self.enterContext(patch.object(worker, "queued_candidates", return_value=candidates))
        def access(user_id):
            if user_id == "ready":
                worker.backend["active"] = None
            return True
        self.approval.side_effect = access
        self.keys.return_value = {"ready": {"use_when": "always"}}
        self.assertIsNone(worker.claim(False))
        self.assertEqual(self.api.call_count, 1)
        self.assertEqual(worker.local_jobs, set())
        self.credit.assert_not_called()

    def test_poll_returns_empty_when_no_job_can_be_routed(self):
        self.enterContext(patch.object(worker, "queued_candidates", return_value=[{"user_id": "u", "id": "j"}]))
        self.assertIsNone(worker.claim(False, {}))
        self.assertEqual(self.api.call_count, 1)
        self.assertEqual(worker.local_jobs, set())

    def test_backend_switch_during_the_database_write_keeps_the_selected_pool(self):
        self.enterContext(patch.object(worker, "queued_candidates", return_value=[{"user_id": "u", "id": "j"}]))
        worker.backend["active"] = "tapis"

        def write(method, query, body):
            if body["status"] != "running":
                return []
            self.assertEqual(body["pool"], "tapis")
            worker.backend["active"] = "local"
            return [{"id": "j", **body}]

        self.api.side_effect = write
        job = worker.claim(True, {})
        self.assertEqual((job["pool"], job["route"]), ("tapis", ("vista", None)))
        self.assertEqual(worker.local_jobs, set())


class QueuePages(unittest.TestCase):
    def test_an_empty_queue_has_no_candidates(self):
        with patch.object(worker, "api", return_value=[]) as api:
            self.assertEqual(list(worker.queued_candidates()), [])
        api.assert_called_once()

    def test_short_database_pages_use_both_cursor_fields_and_a_fixed_upper_bound(self):
        date = "2026-01-02T13:00:00.123456+00:00"
        rows = [{"created_at": date, "id": str(i), "user_id": "u"} for i in (1, 2, 3)]
        with patch.object(worker, "api", side_effect=[[rows[-1]], rows[:1], rows[1:2], []]) as api:
            self.assertEqual(list(worker.queued_candidates()), rows[:2])
        queries = [parse_qs(call.args[1][1:]) for call in api.call_args_list[1:]]
        for query in queries:
            self.assertEqual(query["select"], ["id,user_id,created_at"])
            self.assertEqual(query["order"], ["created_at.asc,id.asc"])
            self.assertIn(f"created_at.eq.{date},id.lte.3", query["and"][0])
        self.assertIn(f"created_at.eq.{date},id.gt.1", queries[1]["and"][0])
        self.assertIn(f"created_at.eq.{date},id.gt.2", queries[2]["and"][0])

    def test_reaching_the_last_id_needs_no_more_reads(self):
        job = {"created_at": "2026-01-01T00:00:00Z", "id": "1", "user_id": "u"}
        with patch.object(worker, "api", side_effect=[[job], [job]]) as api:
            self.assertEqual(list(worker.queued_candidates()), [job])
        self.assertEqual(api.call_count, 2)


class RecoverySlots(unittest.TestCase):
    def setUp(self):
        self.job = {"id": "recover", "pool": "local"}
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(worker, "HERE", self.root))
        self.enterContext(patch.object(worker, "local_jobs", {"recover", "another"}))
        self.enterContext(redirect_stdout(io.StringIO()))

    def test_a_claim_without_a_pid_is_requeued_and_its_slot_released(self):
        with patch.object(worker, "api") as api, patch.object(worker, "wait") as wait:
            worker.resume(self.job)
        api.assert_called_once_with("PATCH", "?id=eq.recover&status=eq.running",
                                    {"status": "queued", "started_at": None, "provider": None, "model": None, "pool": None})
        self.assertEqual(worker.local_jobs, {"another"})
        wait.assert_not_called()

    def test_recovery_watches_the_latest_started_attempt_and_reserves_its_slot(self):
        for name in ("20260101T000000Z", "20260102T000000Z"):
            out = self.root / "runs" / "recover" / name / "run"
            out.mkdir(parents=True)
            (out / "pid").write_text("42")
        worker.local_jobs.discard("recover")
        with patch.object(worker, "wait") as wait:
            worker.resume(self.job)
        wait.assert_called_once_with(self.job, out, resuming=True)
        self.assertEqual(worker.local_jobs, {"another", "recover"})

    def test_a_crashed_action_releases_only_its_slot_even_when_recording_the_failure_is_unavailable(self):
        for refused in (False, True):
            with self.subTest(database_unavailable=refused):
                worker.local_jobs.add("recover")
                action = Mock(side_effect=OSError("launch failed"))
                with patch.object(worker, "finish", side_effect=OSError("offline") if refused else None) as finish:
                    worker.guarded(action, self.job)
                finish.assert_called_once_with(self.job, "failed", "worker error: launch failed")
                self.assertEqual(worker.local_jobs, {"another"})


class WorkerLoop(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.binary = root / "harness/target/debug/harness"
        self.binary.parent.mkdir(parents=True)
        self.binary.touch()
        self.enterContext(patch.object(worker, "EUREKA", root))
        self.enterContext(patch.multiple(worker, HARNESS="", LEAN="", BASE_URL=None, WARM_PODS=True, MAX_JOBS=1))
        self.enterContext(patch.dict(worker.vista, online=True))
        self.enterContext(patch.object(worker, "shared_key", return_value=None))
        self.enterContext(patch.object(worker, "service_key", return_value="fixture"))
        self.enterContext(patch.object(worker, "harness_info", return_value=("fixture", "Lean")))
        self.enterContext(patch.object(worker, "decide_shim"))
        self.warm = self.enterContext(patch.object(worker, "touch_activity"))
        self.enterContext(patch.object(worker.signal, "signal"))
        self.enterContext(patch.object(worker, "refresh_status"))
        self.api = self.enterContext(patch.object(worker, "api"))
        self.claim = self.enterContext(patch.object(worker, "claim"))
        self.sleep = self.enterContext(patch.object(worker.time, "sleep"))
        self.enterContext(redirect_stdout(io.StringIO()))

    def test_no_controller_stops_before_the_worker_opens_the_queue(self):
        self.binary.unlink()
        with self.assertRaisesRegex(SystemExit, "no built harness"):
            worker.main()
        self.api.assert_not_called()
        self.claim.assert_not_called()

    def test_script_entry_point_identifies_the_missing_checkout(self):
        missing = self.binary.parents[3] / "missing-controller"
        with patch.dict(worker.os.environ, {"EUREKA_ROOT": str(missing)}):
            with self.assertRaises(SystemExit) as stopped:
                runpy.run_path(worker.__file__, run_name="__main__")
        self.assertIn(str(missing), str(stopped.exception))
        self.assertIn("scripts/build.sh", str(stopped.exception))

    def test_resumed_pod_uses_no_local_slot_or_warm_pool_activity(self):
        self.api.return_value = [{"id": "pod-job", "pool": "tapis"}]
        self.claim.side_effect = KeyboardInterrupt()
        self.enterContext(patch.object(worker, "local_jobs", set()))
        thread = self.enterContext(patch.object(worker.threading, "Thread"))
        with (patch.object(worker, "WARM_PODS", False), patch.object(worker, "shared_key", return_value="fixture"),
              self.assertRaises(KeyboardInterrupt)):
            worker.main()
        self.assertEqual(worker.local_jobs, set())
        self.assertEqual(thread.call_args.kwargs["args"], (worker.resume, self.api.return_value[0]))
        self.warm.assert_not_called()

    def test_worker_resumes_before_dispatch_retries_transient_errors_and_observes_capacity(self):
        old = {"id": "resumed", "pool": "local"}
        self.enterContext(patch.object(worker, "local_jobs", set()))
        new = {"id": "fresh", "workflow": "autoprove", "theorems": ["t"], "route": ("vista", None), "pool": "local"}
        self.api.side_effect = [OSError("database starting"), [old]]
        resumed, fresh = Mock(), Mock()
        resumed.is_alive.side_effect = [True, False]
        fresh.is_alive.return_value = True
        threads = self.enterContext(patch.object(worker.threading, "Thread", side_effect=[resumed, fresh]))
        first_poll = []

        def observe_slots(_online, *, has_slot):
            count = self.claim.call_count
            if count == 1:
                first_poll.append((has_slot, set(worker.local_jobs)))
                worker.local_jobs.discard("resumed")
            elif count == 2:
                raise OSError("database busy")
            elif count == 3:
                return new
            return None
        self.claim.side_effect = observe_slots
        self.sleep.side_effect = [None, None, None, KeyboardInterrupt()]
        with self.assertRaises(KeyboardInterrupt):
            worker.main()
        self.assertEqual(self.api.call_count, 2)
        self.assertEqual(first_poll, [(False, {"resumed"})])
        self.assertEqual([c.kwargs["has_slot"] for c in self.claim.call_args_list], [False, True, True, False])
        self.assertEqual([c.kwargs["args"] for c in threads.call_args_list], [(worker.resume, old), (worker.run, new)])
        self.assertTrue(all(c.kwargs["daemon"] and c.kwargs["target"] is worker.guarded for c in threads.call_args_list))
        resumed.start.assert_called_once()
        fresh.start.assert_called_once()
        self.warm.assert_called_once()
