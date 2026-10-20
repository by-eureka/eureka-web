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


if __name__ == "__main__":
    unittest.main()
