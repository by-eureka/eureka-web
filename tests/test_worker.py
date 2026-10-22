"""Unit tests for worker.py's routing, pricing and trace reading (no network, no harness).

    python3 -m unittest tests.test_worker -v
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
os.environ.setdefault("BASE_URL", "http://vista.example:1/v1")
os.environ.setdefault("API_KEY_FILE", "/nonexistent")
import worker  # noqa: E402

KEY = {"user_id": "u1", "api_key": "sk-x", "model": "deepseek-flash", "spend_limit_usd": "5", "spent_usd": "1", "use_when": "offline"}


class Routing(unittest.TestCase):
    def test_vista_online_without_key(self):
        self.assertEqual(worker.route_for({"user_id": "u1"}, True, {}), ("vista", None))

    def test_vista_online_key_offline_only(self):
        self.assertEqual(worker.route_for({"user_id": "u1"}, True, {"u1": KEY}), ("vista", None))

    def test_vista_online_key_always(self):
        key = {**KEY, "use_when": "always"}
        self.assertEqual(worker.route_for({"user_id": "u1"}, True, {"u1": key}), ("deepseek", key))

    def test_vista_offline_with_key(self):
        self.assertEqual(worker.route_for({"user_id": "u1"}, False, {"u1": KEY}), ("deepseek", KEY))

    def test_vista_offline_without_key_waits(self):
        self.assertIsNone(worker.route_for({"user_id": "u2"}, False, {"u1": KEY}))


class Pools(unittest.TestCase):
    def setUp(self):
        self.saved = dict(worker.pool); worker.local_jobs.clear()

    def tearDown(self):
        worker.pool.update(self.saved); worker.local_jobs.clear()

    def test_waits_before_the_first_probe(self):
        worker.pool.update(active=None, checked=0)
        self.assertIsNone(worker.pool_available())
        self.assertEqual(worker.pool_detail(), "not checked yet")

    def test_tapis(self):
        worker.pool.update(active="tapis", checked=1)
        self.assertEqual(worker.pool_available(), "tapis")

    def test_local_pool_has_as_many_slots_as_workers(self):
        worker.pool.update(active="local", checked=1, tapis_detail="cannot reach worker")
        self.assertEqual(worker.pool_available(), "local")
        worker.local_jobs.update(str(i) for i in range(worker.LOCAL_WORKERS))
        self.assertIsNone(worker.pool_available())
        self.assertIn("failsafe", worker.pool_detail())

    def test_nothing_reachable(self):
        worker.pool.update(active=None, checked=1, tapis_detail="cannot reach worker", local_detail="no answer")
        self.assertIsNone(worker.pool_available())
        self.assertIn("Tapis pool: cannot reach worker", worker.pool_detail())


class Pricing(unittest.TestCase):
    def test_cost_counts_cache_hits_separately(self):
        usage = {"input_tokens": 1_000_000, "cached_input_tokens": 500_000, "output_tokens": 100_000}
        # 500k misses at $0.30/M + 500k hits at $0.006/M + 100k out at $1.20/M
        self.assertAlmostEqual(worker.cost_usd(usage, "deepseek-flash"), 0.15 + 0.003 + 0.12)

    def test_unknown_model_costs_nothing(self):
        self.assertEqual(worker.cost_usd({"input_tokens": 10}, "DeepSeek-V4.1-Flash"), 0.0)


class Live(unittest.TestCase):
    def test_events_are_trimmed_and_numbered(self):
        state = worker.new_trace_state()
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "trace.jsonl"
            big = "x" * 10000
            events = [
                {"event": "attempt_start", "attempt": "a1", "label": "agent-1", "role": "Lead", "ts_ms": 1000, "artifacts": d},
                {"event": "request_start", "attempt": "a1", "try": 1, "ts_ms": 1001},
                {"event": "model_start", "attempt": "a1", "turn": 1, "ts_ms": 1002, "request": "/x"},
                {"event": "model", "attempt": "a1", "turn": 1, "ts_ms": 2000, "text": big, "usage": {"input_tokens": 5, "cached_input_tokens": 0, "output_tokens": 2, "reasoning_tokens": 0}},
                {"event": "tool_start", "attempt": "a1", "name": "write_file", "call_id": "c1", "ts_ms": 2100,
                 "arguments": json.dumps({"path": "Proofs/Solution.lean", "content": "theorem t : True := trivial"})},
                {"event": "tool", "attempt": "a1", "name": "write_file", "call_id": "c1", "ts_ms": 2200, "error": False, "ms": 1, "output": "ok"},
                {"event": "tool_start", "attempt": "a1", "name": "lean_check", "call_id": "c2", "ts_ms": 2300, "arguments": "{}"},
            ]
            path.write_text("".join(json.dumps(e) + "\n" for e in events))
            worker.read_trace(path, state)
        kinds = [e["event"] for e in state["pending"]]
        self.assertNotIn("request_start", kinds)
        self.assertEqual([e["seq"] for e in state["pending"]], [1, 3, 4, 5, 6, 7])
        model = next(e for e in state["pending"] if e["event"] == "model")
        self.assertTrue(model["data"]["text"].endswith("[10000 chars]"))
        self.assertNotIn("request", next(e for e in state["pending"] if e["event"] == "model_start")["data"])
        progress = worker.progress_record(state, "deepseek-flash")
        agent = progress["agents"][0]
        self.assertEqual((agent["label"], agent["role"], agent["phase"], agent["tool"], agent["turns"]), ("agent-1", "Lead", "tool", "lean_check", 1))
        self.assertEqual(progress["candidate"], "theorem t : True := trivial")
        self.assertEqual(progress["tools"], {"write_file": 1, "lean_check": 1})
        self.assertEqual(progress["events"], 7)
        self.assertIn("cost_usd", progress)


class Alive(unittest.TestCase):
    def test_grace_for_a_pid_that_has_not_exec_d_yet(self):
        import time
        me = os.getpid()  # a python process, not a harness
        self.assertFalse(worker.alive(me))
        self.assertTrue(worker.alive(me, time.time()))                       # just launched: still allowed
        self.assertFalse(worker.alive(me, time.time() - worker.EXEC_GRACE - 1))  # too old to be the launch shell
        self.assertFalse(worker.alive(2 ** 22 - 1, time.time()))             # no such process


class Summaries(unittest.TestCase):
    def test_lean_check(self):
        out = json.dumps([{"command": "#check foo", "success": True, "messages": []},
                          {"command": "#check bar", "success": False, "messages": [{"severity": "error", "text": "unknown identifier 'bar'"}]}])
        s = worker.tool_summary("lean_check", "{}", out)
        self.assertEqual((s["succeeded"], s["total"]), (1, 2))
        self.assertEqual(s["commands"][1]["errors"], ["unknown identifier 'bar'"])

    def test_lean_sync(self):
        out = json.dumps({"path": "Proofs/Solution.lean", "diagnostics": {"counts": {"error": 2, "warning": 1, "total": 3}},
                          "readiness": {"blocking_diagnostics": [{"message": "Type mismatch", "severity": "error", "range": {"start": {"line": 47, "character": 4}}}]}})
        s = worker.tool_summary("lean_sync", "{}", out)
        self.assertEqual((s["errors"], s["warnings"]), (2, 1))
        self.assertEqual(s["diagnostics"][0]["line"], 47)

    def test_shell_and_write(self):
        self.assertEqual(worker.tool_summary("shell", json.dumps({"command": "ls"}), "x\n--- exit status: 0 ---")["exit"], 0)
        w = worker.tool_summary("write_file", json.dumps({"path": "Proofs/Solution.lean", "content": "a := by\n  sorry\nb := sorry"}), "")
        self.assertEqual((w["sorries"], w["lines"]), (2, 3))

    def test_bad_output_is_tolerated(self):
        self.assertIsNone(worker.tool_summary("lean_check", "{}", "not json"))


class Trace(unittest.TestCase):
    def events(self):
        u = lambda i, c, o, r: {"input_tokens": i, "cached_input_tokens": c, "output_tokens": o, "reasoning_tokens": r}
        return [
            {"event": "attempt_start", "attempt": "a1", "label": "agent-1"},
            {"event": "model", "attempt": "a1", "turn": 1, "usage": u(100, 0, 20, 10)},
            {"event": "model", "attempt": "a1", "turn": 2, "usage": u(150, 90, 30, 5)},
            {"event": "attempt_end", "attempt": "a1", "label": "agent-1", "status": "verified", "turns": 2, "termination": "submitted", "usage": u(250, 90, 50, 15)},
            {"event": "run_end", "attempt": "harness", "usage": u(250, 90, 50, 15)},
        ]

    def test_incremental_read_and_record(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "trace.jsonl"
            events = self.events()
            path.write_text("".join(json.dumps(e) + "\n" for e in events[:2]) + '{"event": "model", "partial')
            state = worker.read_trace(path, worker.new_trace_state())
            self.assertEqual(state["turns"], 1)
            self.assertEqual(state["usage"]["input_tokens"], 100)
            # The partial line is retried once complete; nothing is counted twice.
            path.write_text("".join(json.dumps(e) + "\n" for e in events))
            worker.read_trace(path, state)
            self.assertEqual(state["turns"], 2)
            self.assertEqual(state["usage"], {"input_tokens": 250, "cached_input_tokens": 90, "output_tokens": 50, "reasoning_tokens": 15})
            self.assertEqual(len(state["attempts"]), 1)
            record = worker.usage_record(state, "deepseek-flash")
            self.assertEqual(record["turns"], 2)
            self.assertEqual(record["attempts"][0]["label"], "agent-1")
            self.assertAlmostEqual(record["cost_usd"], (160 * 0.30 + 90 * 0.006 + 50 * 1.20) / 1e6, places=6)
            self.assertIn("peak", record["pricing"])
            self.assertNotIn("cost_usd", worker.usage_record(state, "DeepSeek-V4.1-Flash"))

    def test_missing_trace(self):
        state = worker.read_trace(Path("/nonexistent/trace.jsonl"), worker.new_trace_state())
        self.assertEqual(state["turns"], 0)


class Gateway(unittest.TestCase):
    """VISTA: the deployment's own port first, then the LiteLLM gateway with a Tapis token."""

    def setUp(self):
        self.saved = (worker.probe_models, worker.gateway_token, worker.TAPIS_SERVICE_USER, worker.API_KEY_FILE)
        key = tempfile.NamedTemporaryFile("w", delete=False)
        key.write("k")
        key.close()
        worker.API_KEY_FILE = key.name
        self.calls = []

    def tearDown(self):
        worker.probe_models, worker.gateway_token, worker.TAPIS_SERVICE_USER, worker.API_KEY_FILE = self.saved

    def probe(self, answers):
        def fake(url, key):
            self.calls.append((url, key))
            return answers[url]
        worker.probe_models = fake

    def test_direct_first(self):
        self.probe({worker.BASE_URL: (True, "")})
        worker.TAPIS_SERVICE_USER = "op"
        self.assertEqual(worker.probe_vista(), (True, "direct", ""))
        self.assertEqual(len(self.calls), 1)

    def test_gateway_when_port_down(self):
        self.probe({worker.BASE_URL: (False, "HTTP 502"), worker.LITELLM_URL: (True, "")})
        worker.TAPIS_SERVICE_USER = "op"
        worker.gateway_token = lambda valid_for=0: "jwt"
        self.assertEqual(worker.probe_vista(), (True, "litellm", ""))
        self.assertEqual(self.calls[-1], (worker.LITELLM_URL, "jwt"))

    def test_no_gateway_without_service_user(self):
        self.probe({worker.BASE_URL: (False, "HTTP 502")})
        worker.TAPIS_SERVICE_USER = ""
        online, via, detail = worker.probe_vista()
        self.assertFalse(online)
        self.assertIn("HTTP 502", detail)

    def test_gateway_needs_token(self):
        self.probe({worker.BASE_URL: (False, "HTTP 502")})
        worker.TAPIS_SERVICE_USER = "op"
        worker.gateway_token = lambda valid_for=0: None
        online, via, detail = worker.probe_vista()
        self.assertFalse(online)
        self.assertIn("sign in with Tapis", detail)


if __name__ == "__main__":
    unittest.main()
