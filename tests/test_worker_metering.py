"""Run the worker's billing and stop decisions against saved harness traces."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

import worker


PRICE = {"input": 2, "cached": 1, "output": 4, "note": "launch price"}
TOKENS = {"input_tokens": 250000, "cached_input_tokens": 100000, "output_tokens": 25000, "reasoning_tokens": 100}


class MeteredWorker(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.out = root / "runs" / "job" / "launch" / "run"
        self.out.mkdir(parents=True)
        (self.out / "pid").write_text("1234\n")
        event = {"event": "model", "attempt": "lead", "turn": 1, "usage": TOKENS}
        (self.out / "trace.jsonl").write_text(json.dumps(event) + "\n")
        self.job = {"id": "job", "user_id": "account", "provider": worker.OWN, "price": PRICE}
        self.key = {"spent_usd": 0.50, "spend_limit_usd": 1.00}
        self.cancel = None
        self.result = None
        self.enterContext(patch.object(worker, "HERE", root))
        self.enterContext(patch.object(worker, "BUILD_CACHE_DIR", root / "cache"))
        self.alive = self.enterContext(patch.object(worker, "alive", side_effect=[True, False]))
        self.stop = self.enterContext(patch.object(worker.subprocess, "run"))
        self.sleep = self.enterContext(patch.object(worker.time, "sleep"))
        self.transport = self.enterContext(patch.object(worker, "rest", side_effect=self.request))

    def request(self, table, method, query="", body=None, **kwargs):
        if table == "model_keys":
            return [self.key] if self.key is not None else []
        if table == "jobs" and method == "GET":
            return [{"cancel_requested_at": self.cancel}]
        if table == "rpc/finish_personal_job":
            self.result = body
            return True
        return []

    def test_exact_limit_stops_once_and_counts_cached_input_only_once(self):
        worker.wait(self.job, self.out)
        marker = json.loads((self.out.parent / "stop.json").read_text())
        self.assertFalse(marker["cancelled"])
        self.assertIn("your spend limit of $1.00 was reached (launch price)", marker["reason"])
        self.stop.assert_called_once_with([worker.EUREKA / "scripts/stop.sh", self.out], capture_output=True)
        result = self.result["result"]
        self.assertEqual(result["status"], "failed")
        self.assertEqual(result["cost_usd"], 0.5)
        self.assertEqual({k: result["usage"][k] for k in TOKENS}, TOKENS)
        self.assertIsNone(self.result["model_error"])

    def test_compaction_usage_survives_an_interruption_without_adding_proof_turns(self):
        trace = self.out / "trace.jsonl"
        state = worker.new_trace_state({})
        worker.read_trace(trace, state)
        summary = {"input_tokens": 30, "cached_input_tokens": 8, "output_tokens": 12, "reasoning_tokens": 3}
        expected = {key: TOKENS[key] + 2 * summary[key] for key in TOKENS}
        with trace.open("a") as stream:
            for incomplete in ("max_output_tokens", None):
                print(json.dumps({"event": "compaction_model", "attempt": "lead", "number": 1,
                                  "incomplete": incomplete, "usage": summary}), file=stream)
            print(json.dumps({"event": "attempt_end", "attempt": "lead", "turns": 1, "usage": expected}), file=stream)
        worker.read_trace(trace, state)
        progress = worker.progress_record(state, PRICE)
        self.assertEqual(progress["turns"], 1)
        self.assertEqual(progress["usage"], expected)
        self.assertEqual(progress["agents"][0]["usage"], expected)
        self.assertEqual(progress["cost_usd"], 0.5002)
        interrupted = worker.usage_record(state, PRICE)
        self.assertEqual({key: interrupted[key] for key in TOKENS}, expected)
        self.assertEqual(interrupted["cost_usd"], progress["cost_usd"])
        with trace.open("a") as stream:
            print(json.dumps({"event": "run_end", "usage": expected}), file=stream)
        worker.read_trace(trace, state)
        self.assertEqual(worker.usage_record(state, PRICE), interrupted)
        self.assertEqual(worker.progress_record(worker.read_trace(trace, state), PRICE)["usage"], expected)

    def test_cancellation_wins_over_a_simultaneous_budget_stop(self):
        self.cancel = "2026-01-01T12:00:00Z"
        worker.wait(self.job, self.out)
        self.assertEqual(self.result["result"]["status"], "cancelled")
        self.assertEqual(self.result["result"]["log"], "stopped by you")
        self.assertEqual(self.result["result"]["cost_usd"], 0.5)
        self.assertFalse(any(call.args[0] == "model_keys" for call in self.transport.call_args_list))

    def test_removing_a_key_stops_the_run_but_keeps_its_usage(self):
        self.key = None
        worker.wait(self.job, self.out)
        self.assertIn("you removed your model key", self.result["result"]["log"])
        self.assertEqual(self.result["result"]["cost_usd"], 0.5)

    def test_model_error_is_attached_to_the_same_result_as_final_tokens(self):
        self.key["spend_limit_usd"] = 5
        (self.out / "run.log").write_text("model request failed: unavailable\nend of run\n")
        worker.wait(self.job, self.out)
        self.stop.assert_not_called()
        self.assertEqual(self.result["model_error"], "model request failed: unavailable")
        self.assertEqual(self.result["result"]["usage"]["turns"], 1)

    def test_recovery_uses_the_original_price_after_the_account_changes(self):
        self.job.pop("price")
        self.key.update(price_input=20, price_output=40, price_cached=10)
        (self.out.parent / "meta.json").write_text(json.dumps({"files": [], "price": PRICE}))
        self.alive.side_effect = [False]
        worker.resume(self.job)
        self.assertEqual(self.result["result"]["cost_usd"], 0.5)
        self.assertFalse(any(call.args[0] == "model_keys" for call in self.transport.call_args_list))

    def test_a_run_that_started_without_a_price_stays_unpriced_on_recovery(self):
        self.job.pop("price")
        self.key.update(price_input=2, price_output=4, price_cached=1)
        (self.out.parent / "meta.json").write_text(json.dumps({"files": [], "price": None}))
        self.alive.side_effect = [False]
        worker.resume(self.job)
        self.assertIsNone(self.result["result"]["cost_usd"])
        self.assertEqual(self.result["result"]["usage"]["input_tokens"], TOKENS["input_tokens"])

    def test_launch_saves_only_the_rate_for_recovery_and_removes_the_model_key(self):
        fixture_key = "test-only-model-key"
        self.job.update(route=(worker.SHARED, None), pool="local")
        self.stop.return_value.returncode = 0
        with (patch.object(worker.harness_jobs, "build", return_value={"args": [], "files": ["Main.lean"], "paper": None}),
              patch.object(worker, "shared_key", return_value=fixture_key), patch.object(worker, "shared_price", return_value=PRICE),
              patch.object(worker, "wait") as wait):
            worker.run(self.job)
        launched, out = wait.call_args.args
        self.assertEqual(launched["provider"], worker.SHARED)
        metadata = (out.parent / "meta.json").read_text()
        self.assertEqual(json.loads(metadata)["price"], PRICE)
        self.assertNotIn(fixture_key, metadata)
        self.assertFalse((out.parent / ".model-key").exists())

    def test_unacknowledged_transaction_retries_the_identical_terminal_record(self):
        self.transport.side_effect = [ConnectionResetError("lost response"), True]
        self.job["request_id"] = "request"
        with patch.object(worker.project_git, "job_done") as handoff:
            worker.finish(self.job, "verified", "", "proof", usage=TOKENS)
        first, second = self.transport.call_args_list
        self.assertEqual(first, second)
        self.assertEqual(first.args[0], "rpc/finish_personal_job")
        self.sleep.assert_called_once_with(2)
        handoff.assert_called_once()

    def test_polling_outage_replays_events_and_keeps_the_final_personal_result(self):
        attempts = []
        def flaky(table, method, query="", body=None, **kwargs):
            attempts.append((table, method, body))
            if table == "job_events" and sum(a[0] == table for a in attempts) == 1:
                raise OSError("event storage unavailable")
            if (table, method) in (("model_keys", "GET"), ("jobs", "GET")):
                raise OSError("connection lost")
            return self.request(table, method, query, body, **kwargs)
        self.transport.side_effect = flaky
        worker.wait(self.job, self.out)
        events = [body for table, _, body in attempts if table == "job_events"]
        self.assertEqual(len(events), 2)
        self.assertEqual(events[0], events[1])
        self.assertEqual(self.result["result"]["cost_usd"], 0.5)
        self.stop.assert_not_called()

    def test_project_handoff_failure_does_not_repeat_the_confirmed_charge(self):
        self.job["request_id"] = "request"
        with patch.object(worker.project_git, "job_done", side_effect=OSError("worktree unavailable")) as handoff:
            worker.finish(self.job, "verified", "", "proof", usage=TOKENS)
        self.transport.assert_called_once()
        handoff.assert_called_once()
        self.assertEqual(self.result["result"]["proof"], "proof")

    def test_cancellation_waits_for_shutdown_before_delivering_and_evicting_obsolete_cache(self):
        self.cancel = "2026-01-01T12:00:00Z"
        self.alive.side_effect = [True, True, False]
        stale = worker.build_cache("obsolete")
        worker.os.utime(stale, (1, 1))
        worker.wait(self.job, self.out)
        self.sleep.assert_called_once_with(2)
        self.stop.assert_called_once()
        self.assertEqual(self.result["result"]["status"], "cancelled")
        self.assertFalse(stale.exists())

    def test_another_workers_result_does_not_repeat_the_project_handoff(self):
        self.transport.side_effect = [False]
        self.job["request_id"] = "request"
        with patch.object(worker.project_git, "job_done") as handoff:
            worker.finish(self.job, "failed", "superseded", usage=TOKENS)
        handoff.assert_not_called()

    def test_refused_terminal_write_keeps_the_proof_for_a_future_worker(self):
        self.transport.side_effect = HTTPError("http://localhost", 403, "refused", {}, None)
        worker.guarded(lambda job: worker.finish(job, "verified", "", "proof", usage=TOKENS), self.job)
        self.assertEqual([c.args[0] for c in self.transport.call_args_list], ["rpc/finish_personal_job"])
        self.sleep.assert_not_called()

    def test_shared_job_stops_when_another_job_spends_the_remaining_account_credit(self):
        self.job["provider"] = worker.SHARED
        self.alive.side_effect = [True, True, False]
        totals = iter([0.1, 0.5])
        finishes = []
        def with_shared_usage(table, method, query="", body=None, **kwargs):
            if table == "rpc/shared_model_spend":
                self.assertEqual(body, {"account_id": self.job["user_id"], "excluding_job": self.job["id"]})
                return next(totals)
            if table == "jobs" and method == "PATCH" and "finished_at" in body:
                finishes.append(body)
            return self.request(table, method, query, body, **kwargs)
        self.transport.side_effect = with_shared_usage
        with patch.object(worker, "SHARED_USER_LIMIT", 1):
            worker.wait(self.job, self.out)
        self.stop.assert_called_once()
        self.sleep.assert_called_once_with(5)
        final, = finishes
        self.assertIn("your account has used the $1.00", final["log"])
        self.assertEqual(final["cost_usd"], 0.5)

    def test_shared_job_cap_uses_the_current_trace_independently_of_daily_admission(self):
        self.job["provider"] = worker.SHARED
        with (patch.object(worker, "user_spent", return_value=0.1), patch.object(worker, "SHARED_USER_LIMIT", 5),
              patch.object(worker, "SHARED_JOB_LIMIT", 0.5), patch.object(worker, "shared_spent") as daily):
            worker.wait(self.job, self.out)
        self.stop.assert_called_once()
        self.assertIn("budget of $0.50 per job", json.loads((self.out.parent / "stop.json").read_text())["reason"])
        daily.assert_not_called()

    def test_account_spend_query_outage_keeps_the_last_observed_usage_from_other_jobs(self):
        self.job["provider"] = worker.SHARED
        self.alive.side_effect = [True, True, False]
        def another_turn(seconds):
            self.assertEqual(seconds, 5)
            with (self.out / "trace.jsonl").open("a") as trace:
                print(json.dumps({"event": "model", "attempt": "lead", "turn": 2, "usage": TOKENS}), file=trace)
        self.sleep.side_effect = another_turn
        with (patch.object(worker, "user_spent", side_effect=[0.3, None]), patch.object(worker, "SHARED_USER_LIMIT", 1.25),
              patch.object(worker, "SHARED_JOB_LIMIT", 5)):
            worker.wait(self.job, self.out)
        self.stop.assert_called_once()
        self.assertIn("your account has used the $1.25", json.loads((self.out.parent / "stop.json").read_text())["reason"])

    def test_unmetered_handoff_preserves_diagnostics_without_a_usage_record(self):
        self.job.update(provider="vista", request_id="request")
        self.transport.side_effect = None
        self.transport.return_value = [{"id": "job"}]
        path = self.out / "run.log"
        self.assertEqual(worker.tail(path), "")
        path.write_text("x" * 20000 + "unavailable")
        log = worker.tail(path)
        self.assertEqual(log, path.read_text()[-20000:])
        with patch.object(worker.project_git, "job_done") as handoff:
            worker.finish(self.job, "failed", log)
        handoff.assert_called_once_with(self.job, "failed", [], log[-1500:])
        body = self.transport.call_args.args[3]
        self.assertEqual(body["log"], log)
        self.assertNotIn("usage", body)

    def test_unavailable_accounting_leaves_shared_jobs_queued_and_keeps_vista_available(self):
        self.transport.side_effect = TimeoutError("database unavailable")
        with (patch.dict(worker.shared, ok=True), patch.dict(worker.vista, online=False),
              patch.object(worker, "shared_key", return_value="fixture")):
            self.assertFalse(worker.shared_usable())
            self.assertFalse(worker.has_credit("account"))
            route, reason = worker.serving()
            self.assertEqual(route, "")
            self.assertIn("today's usage is unavailable", reason)
            worker.vista["online"] = True
            self.assertEqual(worker.serving()[0], "vista")
