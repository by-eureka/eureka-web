"""Exercise the worker's heartbeat, routing probes, and retry decisions in isolation."""
from io import BytesIO
import json
from pathlib import Path
import tempfile
from threading import Event, Thread
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

import worker


class WorkerStatus(unittest.TestCase):
    def setUp(self):
        for name in ("vista", "shared", "retrieval", "backend"):
            self.enterContext(patch.dict(getattr(worker, name)))
        self.enterContext(patch.dict(worker.answers, clear=True))
        self.clock = self.enterContext(patch.object(worker.time, "time", return_value=1000))
        self.enterContext(patch("builtins.print"))
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def replace(self, name, **kwargs):
        return self.enterContext(patch.object(worker, name, **kwargs))

    def test_last_sandbox_and_retrieval_service_disappearing_publishes_immediately(self):
        worker.backend.update(active="local", local=True, pods=False, checked=900, probing=True)
        worker.retrieval.update(on=True, detail="ready", checked=900)
        self.replace("probe_pods", return_value=(False, "disabled"))
        self.replace("probe_local", return_value=(False, "image missing"))
        self.replace("probe_retrieval", return_value=(False, "service unavailable"))
        publish = self.replace("publish_status")
        worker.backend_probe_thread()
        self.assertIsNone(worker.backend["active"])
        self.assertFalse(worker.backend["probing"])
        self.assertFalse(worker.retrieval["on"])
        publish.assert_called_once()
        worker.backend_probe_thread()
        publish.assert_called_once()

    def test_pod_recovery_and_retrieval_detail_are_published_even_when_the_pool_stays_the_same(self):
        pods = self.replace("probe_pods", return_value=(True, "one pod"))
        self.replace("probe_local", return_value=(True, "local available"))
        self.replace("probe_retrieval", return_value=(True, "search available"))
        publish = self.replace("publish_status")
        worker.backend_probe_thread()
        self.assertEqual(worker.backend["active"], "tapis")
        self.assertIn("on this server", worker.retrieval["detail"])
        pods.return_value = (True, "two pods")
        worker.backend_probe_thread()
        self.assertEqual(publish.call_count, 2)
        with patch.object(worker, "probe_local", side_effect=RuntimeError("lost connection")):
            with self.assertRaisesRegex(RuntimeError, "lost connection"):
                worker.backend_probe_thread()
        self.assertFalse(worker.backend["probing"])

    def test_periodic_checks_publish_changed_model_details_and_retry_a_failed_database_write(self):
        self.enterContext(patch.object(worker, "BASE_URL", "https://one.example/v1"))
        self.enterContext(patch.object(worker, "STATUS_EVERY", 30))
        vista = self.replace("probe_vista", return_value=(False, "", "not ready"))
        shared = self.replace("probe_shared", return_value=(False, "no shared model"))
        keys = self.replace("check_new_keys")
        self.replace("shared_key", return_value=None)
        rest = self.replace("rest", side_effect=[OSError("database down"), [], [], []])
        thread = self.enterContext(patch.object(worker.threading, "Thread"))
        worker.refresh_status()
        self.assertTrue(worker.backend["probing"])
        thread.assert_called_once_with(target=worker.backend_probe_thread, daemon=True)
        self.assertEqual(worker.vista["published"], 0)
        worker.refresh_status()
        self.assertEqual(worker.vista["published"], 1000)
        self.assertEqual((vista.call_count, keys.call_count, shared.call_count), (1, 1, 1))
        worker.refresh_status(); self.assertEqual(rest.call_count, 2)
        self.clock.return_value += 30
        vista.return_value = (False, "", "timed out")
        worker.refresh_status()
        self.assertEqual(rest.call_count, 3)
        self.assertEqual(rest.call_args.args[3]["detail"], "timed out")
        self.clock.return_value += 60
        worker.refresh_status()
        self.assertEqual(rest.call_count, 4)
        self.assertEqual(thread.call_count, 1)

    def test_local_retrieval_and_pod_probe_prerequisites_and_outages(self):
        self.enterContext(patch.object(worker, "PACKAGES", self.root / "packages"))
        with patch.object(worker, "LOCAL_SANDBOXES", False):
            self.assertFalse(worker.probe_local()[0])
        with patch.object(worker, "RETRIEVAL", "0"):
            self.assertEqual(worker.probe_retrieval(), (False, "disabled"))
        self.enterContext(patch.object(worker, "LOCAL_SANDBOXES", True))
        self.enterContext(patch.object(worker, "RETRIEVAL", "1"))
        run = self.enterContext(patch.object(worker.subprocess, "run", return_value=SimpleNamespace(returncode=1, stdout="")))
        self.assertIn("not built", worker.probe_local()[1])
        self.assertIn("not built", worker.probe_retrieval()[1])
        run.return_value = SimpleNamespace(returncode=0, stdout="")
        self.assertIn("missing", worker.probe_local()[1])
        self.assertIn("healthy", worker.probe_retrieval()[1])
        (self.root / "packages").mkdir(); run.return_value.stdout = "container"
        self.assertTrue(worker.probe_local()[0]); self.assertTrue(worker.probe_retrieval()[0])
        run.side_effect = OSError("daemon offline")
        self.assertFalse(worker.probe_local()[0]); self.assertFalse(worker.probe_retrieval()[0])

        with patch.object(worker, "TAPIS_PODS", False):
            self.assertFalse(worker.probe_pods()[0])
        self.enterContext(patch.object(worker, "TAPIS_PODS", True))
        with patch.object(worker, "POD_IMAGE", ""):
            self.assertIn("POD_IMAGE", worker.probe_pods()[1])
        self.enterContext(patch.object(worker, "POD_IMAGE", "fixture:stable"))
        token = self.replace("pod_token", return_value=(None, "signed out"))
        self.assertEqual(worker.probe_pods(), (False, "signed out"))
        token.return_value = ("fixture", "signed in")
        reply = BytesIO(json.dumps({"result": [{"pod_id": "eur-demo"}, {"pod_id": "other"}]}).encode())
        http = self.enterContext(patch.object(worker.urllib.request, "urlopen", return_value=reply))
        self.assertIn("1 running", worker.probe_pods()[1])
        http.side_effect = HTTPError("https://example.test", 503, "unavailable", {}, None)
        self.assertEqual(worker.probe_pods(), (False, "TACC Pods API: HTTP 503"))
        http.side_effect = TimeoutError()
        self.assertIn("unreachable", worker.probe_pods()[1])

    def test_models_completion_and_responses_report_the_gateway_result(self):
        url = "https://one.example/v1"
        def reply(status, data):
            stream = BytesIO(json.dumps(data).encode()); stream.status = status
            return stream
        http = self.enterContext(patch.object(worker.urllib.request, "urlopen"))
        for status in (200, 202):
            http.return_value = reply(status, {})
            self.assertEqual(worker.probe_models(url, "fixture")[0], status == 200)
        self.assertEqual(http.call_args.args[0].full_url, url + "/models")
        for status in (401, 402, 403, 404, 429, 500):
            http.side_effect = HTTPError(url, status, "unavailable", {}, BytesIO(b'{"error":{"message":"fixture"}}'))
            self.assertIn(f"HTTP {status}", worker.probe_responses(url, "fixture", "demo")[1])
        http.side_effect = HTTPError(url, 403, "no", {}, BytesIO(b"bad json"))
        self.assertIn("refused the key", worker.probe_responses(url, "fixture", "demo")[1])
        self.assertEqual(worker.probe_models(url, "fixture"), (False, "HTTP 403"))
        for body in ({"error": {"message": "quota exhausted"}}, {"error": "not supported"}, []):
            http.side_effect = None; http.return_value = reply(200, body)
            ok, detail = worker.probe_responses(url, "fixture", "demo")
            self.assertFalse(ok)
            if isinstance(body, dict): self.assertIn("quota exhausted" if isinstance(body["error"], dict) else "not supported", detail)
        http.return_value = reply(200, {"id": "response", "output": []})
        self.assertEqual(worker.probe_responses(url, "fixture", "demo"), (True, ""))
        request = http.call_args.args[0]
        self.assertEqual(json.loads(request.data)["model"], "demo")
        http.side_effect = TimeoutError()
        self.assertFalse(worker.probe_responses(url, "fixture", "demo")[0]); self.assertFalse(worker.probe_models(url, "fixture")[0])
        http.side_effect = None; http.return_value = reply(200, {})
        self.assertEqual(worker.probe_completion(url, "fixture", "demo"), (True, ""))
        calls = http.call_count
        self.assertTrue(worker.probe_completion(url, "fixture", "demo")[0])
        self.assertEqual(http.call_count, calls)
        http.side_effect = HTTPError(url, 503, "no", {}, None)
        self.assertFalse(worker.probe_completion("https://two.example", "fixture", "demo")[0])
        self.clock.return_value += 301
        http.side_effect = TimeoutError()
        self.assertFalse(worker.probe_completion(url, "fixture", "demo")[0])

    def test_shared_probe_uses_its_own_cache_and_observes_credential_rotation(self):
        key = self.replace("shared_key", return_value=None)
        price = self.replace("shared_price", return_value=None)
        probe = self.replace("probe_responses", return_value=(False, "rate limited"))
        self.assertFalse(worker.probe_shared()[0]); key.return_value = "first-fixture"
        with patch.object(worker, "SHARED_MODEL", ""): self.assertFalse(worker.probe_shared()[0])
        self.enterContext(patch.object(worker, "SHARED_MODEL", "shared"))
        self.assertIn("no price", worker.probe_shared()[1]); price.return_value = {"input": 0}
        self.assertIn("rate limited", worker.probe_shared()[1])
        probe.return_value = (True, "")
        self.assertFalse(worker.probe_shared()[0]); probe.assert_called_once()
        key.return_value = "second-fixture"
        self.assertEqual(worker.probe_shared(), (True, ""))
        self.clock.return_value += 301
        self.assertTrue(worker.probe_shared()[0])
        self.assertEqual(probe.call_count, 3)

    def test_gateway_prices_cache_valid_entries_and_preserve_the_launch_price(self):
        self.enterContext(patch.dict(worker.price_lists, clear=True))
        self.enterContext(patch.object(worker, "PRICE_LISTS", {"gateway.test": "https://gateway.test/catalog"}))
        url = "https://api.gateway.test/api"; model = "proof"
        entries = [{"id": model, "pricing": {"prompt": "0.000002", "completion": "0.000004", "input_cache_read": 0}},
                   None, {"id": "unpriced"},
                   {"id": "default", "pricing": {"prompt": "0.000001", "completion": "0.000002"}},
                   {"id": "incomplete", "pricing": {}}, {"id": "bad", "pricing": {"prompt": "no", "completion": 2}},
                   {"id": "unbounded", "pricing": {"prompt": "NaN", "completion": 2}}]
        http = self.enterContext(patch.object(worker.urllib.request, "urlopen", return_value=BytesIO(json.dumps({"data": entries}).encode())))
        self.assertIsNone(worker.listed_price("https://unlisted.test", model))
        price = worker.listed_price(url, model)
        self.assertEqual([price[k] for k in ("input", "output", "cached")], [2, 4, 0])
        self.assertEqual(worker.listed_price(url, "default")["cached"], 1)
        for name in ("unbounded", "bad", "missing", "incomplete"):
            self.assertIsNone(worker.listed_price(url, name))
        http.assert_called_once()
        self.clock.return_value += 21601; http.side_effect = OSError("down")
        self.assertEqual(worker.listed_price(url, model), price)
        worker.price_lists.clear()
        self.assertIsNone(worker.listed_price(url, model))
        for cost in (price, None):
            (self.root / "meta.json").write_text(json.dumps({"price": cost}))
            self.assertEqual(worker.job_price({}, self.root), cost)
            self.assertIsNone(worker.job_price({"price": None}, self.root))
        (self.root / "meta.json").write_text('{"price":{}}')
        setting = {"price_input": 5, "price_output": 6}
        read_key = self.replace("key_row", return_value=setting)
        self.assertEqual(worker.job_price({"id": "job", "provider": worker.OWN, "user_id": "u"}, self.root)["cached"], 5)
        read_key.side_effect = OSError("unavailable")
        self.assertIsNone(worker.job_price({"id": "job", "provider": worker.OWN, "user_id": "u"}, self.root))
        self.replace("shared_price", return_value=price)
        self.assertEqual(worker.job_price({"provider": worker.SHARED}, self.root), price)
        self.assertIsNone(worker.job_price({"provider": "vista"}, self.root))

    def test_key_check_records_only_the_setting_it_actually_probed(self):
        def setting(user):
            return {"user_id": user, "base_url": "https://gateway.test", "api_key": "fixture",
                    "model": "demo", "updated_at": "2026-01-01T00:00:00+00:00"}
        rows = [setting("a"), setting("b"), setting("c")]
        rest = self.replace("rest", side_effect=[rows, OSError("late write"), [], []])
        self.replace("safe_endpoint", side_effect=["unavailable", None, None])
        probes = self.replace("probe_responses", side_effect=[(True, ""), (False, "not available")])
        worker.check_new_keys()
        self.assertEqual(probes.call_count, 2)
        for i, problem in enumerate(("unavailable", None, "not available"), 1):
            args = rest.call_args_list[i].args
            self.assertEqual(args[:2], ("model_keys", "PATCH"))
            self.assertEqual(args[3]["check_error"], problem)
            self.assertIn("updated_at=eq.2026-01-01T00%3A00%3A00%2B00%3A00", args[2])
            self.assertNotIn("fixture", args[2])
        rest.side_effect = OSError("down")
        worker.check_new_keys()
        self.assertEqual(probes.call_count, 2)

    def test_gateway_credential_refresh_and_vista_fallback_use_the_configured_account(self):
        refresh = self.enterContext(patch.object(worker.tapis_auth, "refresh_access"))
        with patch.object(worker, "TAPIS_SERVICE_USER", ""):
            self.assertIsNone(worker.gateway_token(1800))
            refresh.assert_not_called()
        with patch.object(worker, "TAPIS_SERVICE_USER", "operator"):
            refresh.return_value = "fixture"
            self.assertEqual(worker.gateway_token(1800), "fixture")
            refresh.assert_called_once_with("operator", 1800)
            refresh.side_effect = OSError("refresh unavailable")
            self.assertIsNone(worker.gateway_token())
            with patch.object(worker, "BASE_URL", ""):
                self.assertEqual(worker.probe_vista(), (False, "", "not configured"))
            keyfile = self.root / "direct"
            with patch.object(worker, "BASE_URL", "https://direct.example"), patch.object(worker, "API_KEY_FILE", str(keyfile)):
                self.assertIn("key file", worker.probe_vista()[2])
                keyfile.write_text("fixture")
                self.replace("probe_models", return_value=(False, "HTTP 503"))
                with patch.object(worker, "LITELLM_MODEL", ""):
                    self.assertEqual(worker.probe_vista(), (False, "", "port: HTTP 503"))
                with patch.object(worker, "LITELLM_MODEL", "demo"):
                    online, via, detail = worker.probe_vista()
                    self.assertEqual((online, via), (False, ""))
                    self.assertIn("operator must sign in", detail)
                    refresh.side_effect = None
                    with patch.object(worker, "probe_completion") as complete:
                        self.assertEqual(worker.probe_vista(), (False, "", "port: HTTP 503; gateway: HTTP 503"))
                        complete.assert_not_called()

    def test_unconfigured_vista_heartbeat_still_publishes_the_routing_change(self):
        self.replace("probe_vista", return_value=(False, "", "not configured"))
        publish = self.replace("publish_status")
        worker.shared["checked"] = worker.backend["checked"] = 1000
        with patch.object(worker, "BASE_URL", ""):
            worker.refresh_status()
        self.assertFalse(worker.vista["online"])
        self.assertEqual(worker.vista["detail"], "not configured")
        publish.assert_called_once()

    def test_shared_settings_use_the_current_key_file_and_explicit_zero_cached_price(self):
        keyfile = self.root / "shared"
        with patch.object(worker, "SHARED_KEY_FILE", keyfile):
            self.assertIsNone(worker.shared_key())
            keyfile.write_text("\n")
            self.assertIsNone(worker.shared_key())
            keyfile.write_text(" fixture\n")
            self.assertEqual(worker.shared_key(), "fixture")
        with patch.dict(worker.os.environ, {"SHARED_PRICE_INPUT": "2", "SHARED_PRICE_OUTPUT": "6",
                                            "SHARED_PRICE_CACHED": "0"}):
            price = worker.job_price({"provider": worker.SHARED}, self.root)
        self.assertEqual((price["input"], price["output"], price["cached"]), (2, 6, 0))
        self.assertIsNone(worker.price_of(None))

    def test_pod_token_file_is_reused_until_it_needs_renewal(self):
        keyfile = self.root / "pod-token"
        self.enterContext(patch.object(worker, "POD_TOKEN_FILE", keyfile))
        renew = self.enterContext(patch.object(worker.tapis_auth, "pods_access", return_value=("fixture", "renewed")))
        self.assertEqual(worker.pod_token(), ("fixture", "renewed"))
        self.assertEqual(keyfile.read_text(), "fixture\n")
        with patch.object(worker.os, "replace") as replace:
            self.assertEqual(worker.pod_token(), ("fixture", "renewed"))
            replace.assert_not_called()
        renew.side_effect = OSError("service unavailable")
        with patch.object(worker.tapis_auth, "jwt_expiry", return_value=5000):
            token, detail = worker.pod_token()
            self.assertEqual(token, "fixture")
            self.assertIn("pod-token", detail)
        with patch.object(worker.tapis_auth, "jwt_expiry", return_value=1001):
            token, detail = worker.pod_token()
            self.assertIsNone(token)
            self.assertIn("service unavailable", detail)

    def test_harness_version_and_verifier_setup_reflect_the_selected_checkout(self):
        self.enterContext(patch.object(worker, "EUREKA", self.root))
        run = self.enterContext(patch.object(worker.subprocess, "run"))
        toolchain = self.root / "examples/simple/lean-toolchain"
        toolchain.parent.mkdir(parents=True); toolchain.write_text("leanprover/lean4:v4.35.0")
        run.side_effect = [SimpleNamespace(stdout="dev\n"), SimpleNamespace(stdout="abc123\n")]
        self.assertEqual(worker.harness_info(), ("dev abc123", "Lean 4.35.0"))
        toolchain.write_text("nightly"); run.side_effect = OSError("git unavailable")
        self.assertEqual(worker.harness_info(), ("", "nightly"))
        toolchain.unlink(); self.assertEqual(worker.harness_info(), ("", ""))
        self.enterContext(patch.dict(worker.shim, on=False, detail=""))
        self.enterContext(patch.object(worker.shutil, "which", return_value="/tools/bwrap"))
        run.side_effect = None; run.reset_mock(); run.return_value = SimpleNamespace(returncode=0)
        with patch.object(worker, "VERIFY_SHIM", "0"): worker.decide_shim()
        run.assert_not_called()
        with patch.object(worker, "VERIFY_SHIM", "auto"): worker.decide_shim()
        self.assertFalse(worker.shim["on"])
        with patch.object(worker, "VERIFY_SHIM", "1"):
            worker.decide_shim()
            self.assertTrue(worker.shim["on"])
            self.assertIn("inspect", run.call_args.args[0])
        with patch.object(worker, "VERIFY_SHIM", "auto"):
            run.side_effect = [OSError("no bwrap"), SimpleNamespace(returncode=1), SimpleNamespace(returncode=1, stderr="build failed")]
            worker.decide_shim()
            self.assertIn("build", run.call_args.args[0])
            run.side_effect = OSError("no docker")
            worker.decide_shim()
        env = worker.harness_env(self.root)
        self.assertEqual(env["VERIFY_RW"], str(self.root))
        self.assertEqual(env["VERIFY_IMAGE"], worker.SHIM_IMAGE)

    def test_rest_uses_the_service_key_format_and_reuses_the_key_for_the_next_poll(self):
        keyfile = self.root / "service"
        self.enterContext(patch.object(worker, "SERVICE_KEY_FILE", keyfile))
        http = self.enterContext(patch.object(worker.urllib.request, "urlopen"))
        for key in ("eyJfixture", "sb_secret_fixture"):
            with self.subTest(key=key), patch.object(worker, "_key", None):
                keyfile.write_text(key + "\n")
                http.return_value = BytesIO(b'[{"id":1}]')
                self.assertEqual(worker.rest("jobs", "GET", "?limit=1"), [{"id": 1}])
                request = http.call_args.args[0]
                self.assertEqual(request.get_header("Apikey"), key)
                self.assertEqual(request.get_header("Authorization"), "Bearer " + key if key.startswith("eyJ") else None)
                keyfile.unlink(); http.return_value = BytesIO(b"")
                self.assertEqual(worker.api("PATCH", "?id=eq.1", {"status": "running"}), [])
                self.assertEqual(json.loads(http.call_args.args[0].data), {"status": "running"})

    def test_unavailable_gateways_and_database_leave_actionable_routing_status(self):
        with patch.object(worker.socket, "getaddrinfo", side_effect=OSError("DNS unavailable")):
            self.assertIn("does not resolve", worker.safe_endpoint("https://example.test/v1"))
        self.replace("rest", side_effect=OSError("service unavailable"))
        self.assertEqual(worker.usable_keys(), {})
        with (patch.dict(worker.vista, online=False), patch.dict(worker.shared, ok=True),
              patch.object(worker, "SERVE_WITH", "vista"), patch.object(worker, "shared_spent", return_value=0),
              patch.object(worker, "SHARED_DAILY_LIMIT", 1)):
            route, detail = worker.serving()
            self.assertEqual(route, worker.SHARED)
            self.assertIn("VISTA is not answering", detail)

    def test_failed_model_response_does_not_mark_the_account_available(self):
        for body in ({"status": "failed", "output": []}, {"status": "cancelled", "output": []}, {"output": {}}):
            with patch.object(worker.urllib.request, "urlopen", return_value=BytesIO(json.dumps(body).encode())):
                self.assertEqual(worker.probe_responses("https://model.example", "fixture", "demo"),
                                 (False, "the gateway did not return a model response"))

    def test_missing_host_verifier_builds_the_container_before_use(self):
        with (patch.object(worker, "VERIFY_SHIM", "auto"), patch.dict(worker.shim),
              patch.object(worker.shutil, "which", return_value=None),
              patch.object(worker.subprocess, "run", side_effect=[SimpleNamespace(returncode=1),
                                                                  SimpleNamespace(returncode=0)]) as run):
            worker.decide_shim()
            self.assertTrue(worker.shim["on"])
            self.assertEqual([c.args[0][:2] for c in run.call_args_list], [["docker", "image"], ["docker", "build"]])

    def test_overlapping_heartbeat_writers_preserve_the_newest_view(self):
        self.replace("serving", return_value=("", "no shared model"))
        first_entered, second_started, second_wrote, release = Event(), Event(), Event(), Event()
        written = []
        def write(_table, _method, _query, row, **_):
            if row["pool_online"]:
                first_entered.set()
                release.wait(3)
            else:
                second_wrote.set()
            written.append(row["pool_online"])
        self.replace("rest", side_effect=write)
        worker.backend.update(active="local", checked=1)
        first = Thread(target=worker.publish_status)
        def publish_offline():
            second_started.set()
            worker.publish_status()
        second = Thread(target=publish_offline)
        first.start()
        try:
            self.assertTrue(first_entered.wait(3))
            worker.backend["active"] = None
            second.start()
            self.assertTrue(second_started.wait(3))
            self.assertFalse(second_wrote.wait(0.1))
        finally:
            release.set()
            first.join(3)
            if second.ident is not None: second.join(3)
        self.assertEqual(written, [True, False])
