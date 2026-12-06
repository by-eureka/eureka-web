"""Unit tests for worker.py's routing, pricing and trace reading (no network, no harness).

    python3 -m unittest tests.test_worker -v
"""
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import worker  # noqa: E402

KEY = {"user_id": "u1", "api_key": "sk-x", "base_url": "https://gateway.example/v1", "model": "lab/model-a", "spend_limit_usd": "5", "spent_usd": "1", "use_when": "offline"}
PRICE = {"input": 0.30, "cached": 0.006, "output": 1.20, "note": "estimated at the prices you entered"}


class Routing(unittest.TestCase):
    def test_vista_online_without_key(self):
        self.assertEqual(worker.route_for({"user_id": "u1"}, True, {}), ("vista", None))

    def test_vista_online_key_offline_only(self):
        self.assertEqual(worker.route_for({"user_id": "u1"}, True, {"u1": KEY}), ("vista", None))

    def test_vista_online_key_always(self):
        key = {**KEY, "use_when": "always"}
        self.assertEqual(worker.route_for({"user_id": "u1"}, True, {"u1": key}), (worker.OWN, key))

    def test_vista_offline_with_key(self):
        self.assertEqual(worker.route_for({"user_id": "u1"}, False, {"u1": KEY}), (worker.OWN, KEY))

    def test_vista_offline_without_key_waits(self):
        self.assertIsNone(worker.route_for({"user_id": "u2"}, False, {"u1": KEY}))


class Service(unittest.TestCase):
    """The key the service provides for everyone, and VISTA when it is configured."""

    def test_service_key_serves_everyone_when_preferred(self):
        self.assertEqual(worker.route_for({"user_id": "u1"}, False, {}, True, "shared"), (worker.SHARED, None))
        self.assertEqual(worker.route_for({"user_id": "u1"}, True, {}, True, "shared"), (worker.SHARED, None))

    def test_vista_first_when_preferred(self):
        self.assertEqual(worker.route_for({"user_id": "u1"}, True, {}, True, "vista"), ("vista", None))
        self.assertEqual(worker.route_for({"user_id": "u1"}, False, {}, True, "vista"), (worker.SHARED, None))

    def test_own_key_always_wins(self):
        key = {"use_when": "always"}
        self.assertEqual(worker.route_for({"user_id": "u1"}, True, {"u1": key}, True, "shared"), (worker.OWN, key))

    def test_own_key_is_the_last_resort(self):
        key = {"use_when": "offline"}
        self.assertEqual(worker.route_for({"user_id": "u1"}, False, {"u1": key}, True, "shared"), (worker.SHARED, None))
        self.assertEqual(worker.route_for({"user_id": "u1"}, False, {"u1": key}, False, "shared"), (worker.OWN, key))
        self.assertIsNone(worker.route_for({"user_id": "u2"}, False, {"u1": key}, False, "shared"))

    def test_serving_says_whose_credentials(self):
        saved = (dict(worker.shared), dict(worker.vista), worker.SERVE_WITH, worker.shared_spent)
        key = worker.shared_key
        self.addCleanup(lambda: setattr(worker, "shared_key", key))
        worker.shared_key = lambda: "sk-operator"
        try:
            worker.SERVE_WITH = "shared"
            worker.shared.update(ok=True, detail="")
            worker.vista.update(online=False, via="", detail="port: HTTP 502")
            worker.shared_spent = lambda: 1.5
            serve, detail = worker.serving()
            self.assertEqual(serve, worker.SHARED)
            self.assertIn("the model Eureka provides", detail)
            self.assertIn("$1.50", detail)
            worker.shared_spent = lambda: worker.SHARED_DAILY_LIMIT + 1
            self.assertEqual(worker.serving()[0], "")
            self.assertFalse(worker.shared_usable())
            worker.vista.update(online=True, via="direct")
            self.assertEqual(worker.serving()[0], "vista")
            worker.shared.update(ok=False, detail="the shared model does not answer: HTTP 401")
            worker.vista.update(online=False)
            serve, detail = worker.serving()
            self.assertEqual(serve, "")
            self.assertIn("HTTP 401", detail)
        finally:
            worker.shared.clear(); worker.shared.update(saved[0])
            worker.vista.clear(); worker.vista.update(saved[1])
            worker.SERVE_WITH, worker.shared_spent = saved[2], saved[3]


class Sandboxes(unittest.TestCase):
    def setUp(self):
        self.saved = dict(worker.backend); worker.local_jobs.clear()

    def tearDown(self):
        worker.backend.update(self.saved); worker.local_jobs.clear()

    def test_waits_before_the_first_probe(self):
        worker.backend.update(active=None, checked=0)
        self.assertIsNone(worker.backend_available())
        self.assertEqual(worker.backend_detail(), "not checked yet")

    def test_pods(self):
        worker.backend.update(active="tapis", checked=1, pods_detail="one TACC pod per agent")
        self.assertEqual(worker.backend_available(), "tapis")
        self.assertIn("TACC pod", worker.backend_detail())

    def test_this_server_has_as_many_slots_as_local_jobs(self):
        worker.backend.update(active="local", checked=1, pods_detail="no TACC account connected for the pods",
                              local_detail="one container per agent on this server")
        self.assertEqual(worker.backend_available(), "local")
        worker.local_jobs.update(str(i) for i in range(worker.LOCAL_JOBS))
        self.assertIsNone(worker.backend_available())
        self.assertIn("no TACC account", worker.backend_detail())

    def test_nothing_usable(self):
        worker.backend.update(active=None, checked=1, pods_detail="TACC Pods API: HTTP 401", local_detail="eureka-lean:dev is not built")
        self.assertIsNone(worker.backend_available())
        self.assertIn("HTTP 401", worker.backend_detail())
        self.assertIn("not built", worker.backend_detail())

    def test_one_slow_answer_does_not_move_sandboxes_off_the_pods(self):
        worker.backend.update(pods=True, pods_failures=0)
        slow = (False, "TACC Pods API unreachable (TimeoutError)")
        for n in range(1, worker.POD_PATIENCE):
            ok, detail = worker.steady_pods(*slow)
            self.assertTrue(ok)
            self.assertIn(f"last {n} check", detail)
        self.assertEqual(worker.steady_pods(*slow), slow)              # enough in a row: move
        worker.backend.update(pods=False)
        self.assertEqual(worker.steady_pods(*slow), slow)              # and stay moved while it fails
        self.assertEqual(worker.steady_pods(True, "one TACC pod per agent"), (True, "one TACC pod per agent"))
        self.assertEqual(worker.backend["pods_failures"], 0)           # one good answer brings it back

    def test_a_missing_token_is_not_a_hiccup(self):
        worker.backend.update(pods=True, pods_failures=0)
        self.assertFalse(worker.steady_pods(False, "the TACC token expired")[0])
        worker.backend.update(pods=True, pods_failures=0)
        self.assertFalse(worker.steady_pods(False, "TACC Pods API: HTTP 401")[0])
        worker.backend.update(pods=True, pods_failures=0)
        self.assertTrue(worker.steady_pods(False, "TACC Pods API: HTTP 503")[0])

    def test_a_token_placed_by_hand_is_used_until_it_expires(self):
        import base64
        saved = (worker.POD_TOKEN_FILE, worker.tapis_auth.pods_access)
        def jwt(exp):
            body = base64.urlsafe_b64encode(json.dumps({"exp": exp}).encode()).decode().rstrip("=")
            return f"h.{body}.s"
        with tempfile.TemporaryDirectory() as d:
            try:
                worker.POD_TOKEN_FILE = Path(d) / "token"
                worker.tapis_auth.pods_access = lambda valid_for=0: (None, "no TACC account connected for the pods")
                token, detail = worker.pod_token()
                self.assertIsNone(token)
                self.assertIn("/auth/tapis/login?for=pods", detail)
                worker.POD_TOKEN_FILE.write_text(jwt(time.time() + 7200) + "\n")
                self.assertEqual(worker.pod_token()[0], jwt(time.time() + 7200)[:2] + worker.POD_TOKEN_FILE.read_text().strip()[2:])
                worker.POD_TOKEN_FILE.write_text(jwt(time.time() - 5) + "\n")
                self.assertIsNone(worker.pod_token()[0])
                worker.tapis_auth.pods_access = lambda valid_for=0: ("fresh", "token of op")
                self.assertEqual(worker.pod_token(), ("fresh", "token of op"))
                self.assertEqual(worker.POD_TOKEN_FILE.read_text(), "fresh\n")
                self.assertEqual(worker.POD_TOKEN_FILE.stat().st_mode & 0o777, 0o600)
            finally:
                worker.POD_TOKEN_FILE, worker.tapis_auth.pods_access = saved


class BuildCaches(unittest.TestCase):
    """Compiled modules per project: least recently used go first, and old ones go anyway."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        saved = (worker.BUILD_CACHE_DIR, worker.BUILD_CACHE_MAX, worker.BUILD_CACHE_DAYS)
        self.addCleanup(lambda: [setattr(worker, n, v) for n, v in zip(("BUILD_CACHE_DIR", "BUILD_CACHE_MAX", "BUILD_CACHE_DAYS"), saved)])
        worker.BUILD_CACHE_DIR = Path(self.dir.name) / "builds"
        worker.BUILD_CACHE_MAX, worker.BUILD_CACHE_DAYS = 2500, 30
        self.now = time.time()

    def cache(self, name, size, days_ago):
        folder = worker.build_cache(name)
        (folder / "build.tgz").write_bytes(b"x" * size)
        os.utime(folder, (self.now - days_ago * 86400,) * 2)

    def left(self):
        return sorted(f.name for f in worker.BUILD_CACHE_DIR.iterdir())

    def test_within_limits_nothing_goes(self):
        self.cache("a", 1000, 1); self.cache("b", 1000, 2)
        self.assertEqual(worker.evict_build_caches(self.now), [])
        self.assertEqual(self.left(), ["a", "b"])

    def test_one_unreadable_project_does_not_prevent_eviction_of_another(self):
        self.cache("unavailable", 10, 2)
        self.cache("stale", 10, 40)
        iterdir = Path.iterdir
        def list_files(folder):
            if folder.name == "unavailable":
                raise OSError("mount unavailable")
            return iterdir(folder)
        with patch.object(Path, "iterdir", list_files):
            self.assertEqual(worker.evict_build_caches(self.now), ["stale"])
        self.assertEqual(self.left(), ["unavailable"])

    def test_warm_pool_activity_refresh_is_best_effort(self):
        warm = Path(self.dir.name) / "warm"
        with patch.object(worker, "WARM_DIR", warm):
            worker.touch_activity()
            stamp = warm / "activity"
            self.assertTrue(stamp.is_file())
            os.utime(stamp, (1, 1))
            worker.touch_activity()
            self.assertGreater(stamp.stat().st_mtime, 1)
            stamp.unlink()
            warm.rmdir()
            warm.write_text("unavailable")
            worker.touch_activity()
            self.assertEqual(warm.read_text(), "unavailable")

    def test_least_recently_used_go_first_when_over_the_size(self):
        self.cache("old", 1000, 9); self.cache("mid", 1000, 5); self.cache("new", 1000, 1)
        self.assertEqual(worker.evict_build_caches(self.now), ["old"])
        self.assertEqual(self.left(), ["mid", "new"])

    def test_a_big_recent_one_does_not_starve_smaller_ones_behind_it(self):
        self.cache("new", 400, 1); self.cache("huge", 5000, 2); self.cache("old", 400, 3)
        self.assertEqual(worker.evict_build_caches(self.now), ["huge"])
        self.assertEqual(self.left(), ["new", "old"])

    def test_unused_for_too_long_goes_even_when_small(self):
        self.cache("stale", 10, 31); self.cache("fresh", 10, 29)
        self.assertEqual(worker.evict_build_caches(self.now), ["stale"])

    def test_using_a_cache_makes_it_recent(self):
        self.cache("a", 1000, 9); self.cache("b", 1000, 5); self.cache("c", 1000, 1)
        worker.build_cache("a")
        self.assertEqual(worker.evict_build_caches(), ["b"])


class Pricing(unittest.TestCase):
    def test_cost_counts_cache_hits_separately(self):
        usage = {"input_tokens": 1_000_000, "cached_input_tokens": 500_000, "output_tokens": 100_000}
        # 500k misses at $0.30/M + 500k hits at $0.006/M + 100k out at $1.20/M
        self.assertAlmostEqual(worker.cost_usd(usage, PRICE), 0.15 + 0.003 + 0.12)

    def test_unknown_model_costs_nothing(self):
        self.assertEqual(worker.cost_usd({"input_tokens": 10}, None), 0.0)

    def test_a_persons_own_prices_come_first(self):
        row = {**KEY, "price_input": "2", "price_output": "8", "price_cached": None}
        self.assertEqual(worker.price_of(row), {"input": 2.0, "output": 8.0, "cached": 2.0, "note": "estimated at the prices you entered"})

    def test_a_gateway_with_a_price_list_is_looked_up(self):
        saved = dict(worker.price_lists)
        self.addCleanup(lambda: (worker.price_lists.clear(), worker.price_lists.update(saved)))
        worker.price_lists["https://openrouter.ai/api/v1/models"] = (worker.time.time(), {"lab/model-a": {"input": 1.0, "output": 4.0, "cached": 0.1}})
        row = {**KEY, "base_url": "https://openrouter.ai/api/v1"}
        self.assertEqual(worker.price_of(row)["output"], 4.0)
        self.assertIn("openrouter.ai", worker.price_of(row)["note"])
        self.assertIsNone(worker.price_of({**row, "model": "lab/unknown"}))
        self.assertIsNone(worker.price_of(KEY))   # a gateway without a list: cost unknown


class OwnGateway(unittest.TestCase):
    """A gateway a person names is called only if it is https and public."""

    def resolves_to(self, address):
        saved = worker.socket.getaddrinfo
        self.addCleanup(lambda: setattr(worker.socket, "getaddrinfo", saved))
        worker.socket.getaddrinfo = lambda host, port, **kw: [(2, 1, 6, "", (address, port))]

    def test_a_public_https_gateway_is_allowed(self):
        self.resolves_to("93.184.216.34")
        self.assertIsNone(worker.safe_endpoint("https://gateway.example/api/v1"))

    def test_launch_passes_the_prepared_project_to_the_personal_gateway_run(self):
        self.resolves_to("93.184.216.34")
        job = {"id": "test-job", "workflow": "autoprove", "pool": "local", "route": (worker.OWN, KEY)}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            script = root / "scripts/run.sh"
            script.parent.mkdir()
            script.write_text('#!/bin/sh\nset -eu\ntest -f "$1/project-marker"\ntest -s "$API_KEY_FILE"\n')
            script.chmod(0o700)

            def prepare(_job, problem, _eureka):
                problem.mkdir()
                (problem / "project-marker").touch()
                return {"files": [], "paper": None, "args": ["--workflow", "autoprove"]}

            with (patch.object(worker, "HERE", root), patch.object(worker, "EUREKA", root),
                  patch.object(worker.harness_jobs, "build", side_effect=prepare),
                  patch.object(worker, "api"), patch.object(worker, "wait") as wait):
                worker.run(job)

            wait.assert_called_once()
            launched_job, out = wait.call_args.args
            self.assertEqual(launched_job["provider"], worker.OWN)
            self.assertEqual(launched_job["model"], KEY["model"])
            self.assertTrue((out.parent / "problem/project-marker").is_file())
            self.assertFalse((out.parent / ".model-key").exists())

    def test_this_machine_and_private_networks_are_refused(self):
        for address in ("127.0.0.1", "10.0.0.5", "192.168.1.9", "169.254.169.254", "::1"):
            self.resolves_to(address)
            self.assertIn("private or local", worker.safe_endpoint("https://gateway.example/v1"))

    def test_only_plain_https_addresses(self):
        self.resolves_to("93.184.216.34")
        for url in ("http://gateway.example/v1", "https://user:pw@gateway.example/v1", "https://gateway.example/v1?x=1", "ftp://gateway.example", ""):
            self.assertIsNotNone(worker.safe_endpoint(url))

    def test_a_setting_whose_check_failed_is_not_used(self):
        saved = worker.rest
        self.addCleanup(lambda: setattr(worker, "rest", saved))
        worker.rest = lambda *a, **k: [{**KEY, "check_error": None}, {**KEY, "user_id": "u2", "check_error": "HTTP 401"}]
        self.assertEqual(list(worker.usable_keys()), ["u1"])


class Live(unittest.TestCase):
    def test_events_are_trimmed_and_numbered(self):
        state = worker.new_trace_state({"Proofs/Solution.lean": "theorem t : True := by sorry"})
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
                {"event": "tool", "attempt": "a1", "name": "write_file", "call_id": "c1", "ts_ms": 2200, "error": False, "ms": 1, "output": "ok",
                 "arguments": json.dumps({"path": "Proofs/Solution.lean", "content": "theorem t : True := trivial"})},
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
        progress = worker.progress_record(state, PRICE)
        agent = progress["agents"][0]
        self.assertEqual((agent["label"], agent["role"], agent["phase"], agent["tool"], agent["turns"]), ("agent-1", "Lead", "tool", "lean_check", 1))
        self.assertEqual(progress["candidate"], "theorem t : True := trivial")
        self.assertEqual(progress["files"], [{"path": "Proofs/Solution.lean", "content": "theorem t : True := trivial",
                                              "sorries": 0, "lines": 1, "changed": True}])
        write = next(e for e in state["pending"] if e["event"] == "tool")
        self.assertEqual(write["data"]["changed"][0]["path"], "Proofs/Solution.lean")
        self.assertEqual(progress["tools"], {"write_file": 1, "lean_check": 1})
        self.assertEqual(progress["events"], 7)
        self.assertIn("cost_usd", progress)


class Alive(unittest.TestCase):
    def test_grace_for_the_launch_shell_and_exit_of_the_harness(self):
        started = 1000
        with patch.object(worker.time, "time", return_value=started + 2), patch.object(Path, "read_bytes") as cmdline:
            cmdline.return_value = b"/bin/sh\0run.sh\0"
            self.assertFalse(worker.alive(123))
            self.assertTrue(worker.alive(123, started))
            self.assertFalse(worker.alive(123, started - worker.EXEC_GRACE))
            cmdline.return_value = b"/opt/eureka/harness\0--store\0/run/store\0"
            self.assertTrue(worker.alive(123, started - worker.EXEC_GRACE))
            cmdline.side_effect = FileNotFoundError()
            self.assertFalse(worker.alive(123, started))



    @unittest.skipUnless(Path("/proc/self/cmdline").exists(), "Linux process command lines")
    def test_self_pid_only_matches_during_the_launch_grace_period(self):
        self.assertFalse(worker.alive(os.getpid()))
        self.assertTrue(worker.alive(os.getpid(), time.time()))
        self.assertFalse(worker.alive(os.getpid(), time.time() - worker.EXEC_GRACE - 1))


class Summaries(unittest.TestCase):
    def test_lean_batch_retains_shortened_diagnostics_and_raw_replies_without_verdicts(self):
        rows = [{"command": "#check Nat", "messages": [], "success": True},
                {"command": "#check missing", "preview": "unknown declaration", "success": False, "truncated": True},
                {"command": "#check old", "raw": "older provider output"}]
        summary = worker.tool_summary("lean_check", "{}", json.dumps(rows))
        self.assertEqual((summary["total"], summary["succeeded"], summary["failed"], summary["unreported"]), (3, 1, 1, 1))
        self.assertTrue(summary["commands"][1]["truncated"])
        self.assertEqual(summary["commands"][1]["preview"], "unknown declaration")
        self.assertIsNone(summary["commands"][2]["success"])
        self.assertEqual(summary["commands"][2]["preview"], "older provider output")

    def test_legacy_probe_details_cannot_turn_an_unreported_verdict_into_a_failure(self):
        results = [{"command": "#check A", "success": "unknown", "messages": "old diagnostic"},
                   {"command": "#check B", "success": False, "messages": ["old text", {"severity": "error", "message": "unknown B"}]}]
        summary = worker.tool_summary("lean_check", "{}", json.dumps(results))
        self.assertEqual((summary["failed"], summary["unreported"]), (1, 1))
        self.assertIsNone(summary["commands"][0]["success"])
        self.assertEqual(summary["commands"][1]["errors"], ["unknown B"])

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
            record = worker.usage_record(state, PRICE)
            self.assertEqual(record["turns"], 2)
            self.assertEqual(record["attempts"][0]["label"], "agent-1")
            self.assertAlmostEqual(record["cost_usd"], (160 * 0.30 + 90 * 0.006 + 50 * 1.20) / 1e6, places=6)
            self.assertIn("estimated", record["pricing"])
            self.assertNotIn("cost_usd", worker.usage_record(state, None))

    def test_missing_trace(self):
        state = worker.read_trace(Path("/nonexistent/trace.jsonl"), worker.new_trace_state())
        self.assertEqual(state["turns"], 0)


class Gateway(unittest.TestCase):
    """VISTA: the deployment's own port first, then the LiteLLM gateway with a Tapis token."""

    def setUp(self):
        self.enterContext(patch.multiple(worker, BASE_URL="https://vista.example/v1", LITELLM_MODEL="vista-model"))
        self.saved = (worker.probe_models, worker.gateway_token, worker.TAPIS_SERVICE_USER, worker.API_KEY_FILE)
        self.completion = worker.probe_completion
        worker.probe_completion = lambda base, key, model: (True, "")
        self.addCleanup(lambda: setattr(worker, "probe_completion", self.completion))
        key = tempfile.NamedTemporaryFile("w", delete=False)
        key.write("k")
        key.close()
        self.addCleanup(Path(key.name).unlink, missing_ok=True)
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

    def test_gateway_lists_the_model_but_it_does_not_answer(self):
        self.probe({worker.BASE_URL: (False, "HTTP 502"), worker.LITELLM_URL: (True, "")})
        worker.TAPIS_SERVICE_USER = "op"
        worker.gateway_token = lambda valid_for=0: "jwt"
        worker.probe_completion = lambda base, key, model: (False, "listed but does not answer (HTTP 500)")
        online, via, detail = worker.probe_vista()
        self.assertFalse(online)
        self.assertIn("does not answer", detail)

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
