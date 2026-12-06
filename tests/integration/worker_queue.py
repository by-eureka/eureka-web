"""Exercise proof dispatch against a disposable Supabase database, without starting a proof."""
from contextlib import ExitStack
from multiprocessing import get_context
import json
import os
import socket
import subprocess
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from uuid import UUID

from signed_in import WEB, local_supabase, ports, service_request

sys.path.insert(0, str(WEB))


def concurrent_claim(barrier, answers):
    import worker
    worker.backend["active"] = "local"
    api = worker.api

    def synchronized(method, query="", body=None):
        if method == "PATCH" and body.get("status") == "running":
            barrier.wait(timeout=15)
        return api(method, query, body)

    with patch.object(worker, "api", synchronized):
        job = worker.claim(True, {})
    answers.put((job["id"], job["pool"]) if job else None)


class WorkerQueue(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        stack = cls.enterClassContext(ExitStack())
        root = Path(stack.enter_context(TemporaryDirectory(prefix="eureka-queue-")))
        port, = ports(1)
        settings = stack.enter_context(local_supabase(root, f"http://127.0.0.1:{port}"))
        service_key = root / "service-key"
        service_key.write_text(settings["SECRET_KEY"])
        stack.enter_context(patch.dict(os.environ, {
            **{k: os.environ[k] for k in ("PATH", "HOME", "TMPDIR") if k in os.environ},
            "SUPABASE_URL": settings["API_URL"], "SUPABASE_SERVICE_KEY_FILE": str(service_key),
            "SHARED_KEY_FILE": str(root / "no-shared-key"), "EUREKA_ROOT": str(root / "no-harness"),
        }, clear=True))
        import worker
        cls.api_url = settings["API_URL"]
        cls.browser_key = settings["PUBLISHABLE_KEY"]
        cls.worker = worker
        cls.root = root
        cls.accounts = {}
        for username in ("waiting", "ready", "unapproved"):
            user = service_request(settings, "/auth/v1/admin/users",
                                   body={"email": username + "@example.test", "email_confirm": True})
            cls.accounts[username] = user["id"]
            worker.rest("tapis_tokens", "POST", body={"username": username, "user_id": user["id"],
                        "access_token": "local-fixture", "refresh_token": "local-fixture",
                        "access_expires_at": "2099-01-01T00:00:00Z"})
            if username != "unapproved":
                worker.rest("prover_access", "POST", body={"username": username, "status": "approved"})

    def setUp(self):
        self.enterContext(patch.dict(self.worker.backend, active="local"))
        self.enterContext(patch.object(self.worker, "local_jobs", set()))
        self.addCleanup(self.worker.rest, "jobs", "DELETE", "?id=not.is.null")

    def test_single_file_limit_matches_the_browser_for_supplementary_unicode(self):
        limits = json.loads((WEB / "tests/contracts/proof-input.json").read_text())["limits"]
        source = "-- " + "𝔸" * (limits["file"] - 3)
        row = {"user_id": self.accounts["ready"], "lean": source, "theorems": ["size_check"]}
        saved, = self.worker.rest("jobs", "POST", body=row)
        self.assertEqual(saved["lean"], source)
        with self.assertRaises(HTTPError) as refused:
            self.worker.rest("jobs", "POST", body={**row, "lean": source + "x"})
        self.assertEqual(json.loads(refused.exception.read())["code"], "23514")
        stored = self.worker.rest("jobs", "GET", "?select=id")
        self.assertEqual(stored, [{"id": saved["id"]}])

    def test_operator_decisions_reach_the_workers_access_check(self):
        uid = self.accounts["unapproved"]
        query = "?username=eq.unapproved"
        self.addCleanup(self.worker.rest, "prover_access", "DELETE", query)
        self.assertFalse(self.worker.tapis_auth.may_prove(uid))
        for action, allowed, status in [("approve", True, "approved"), ("deny", False, "denied"), ("remove", False, None)]:
            with self.subTest(action=action):
                subprocess.run([sys.executable, str(WEB / "scripts/prover-access.py"), action, " Unapproved "],
                               check=True, capture_output=True, timeout=10)
                self.assertEqual(self.worker.tapis_auth.may_prove(uid), allowed)
                rows = self.worker.rest("prover_access", "GET", query + "&select=status")
                self.assertEqual(rows, [{"status": status}] if status else [])

    def test_heartbeat_reaches_a_portal_reader_when_the_last_pool_goes_offline(self):
        w = self.worker
        self.enterContext(patch.dict(w.vista, online=True, via="direct", detail="ready"))
        self.enterContext(patch.dict(w.shared, ok=False))
        self.enterContext(patch.dict(w.retrieval, on=True, detail="available", checked=1))
        self.enterContext(patch.dict(w.backend, active="local", pods=False, local=True, checked=1,
                                    pods_detail="disabled", local_detail="one sandbox"))
        self.enterContext(patch.object(w, "BASE_URL", "https://model.example.test/v1"))
        self.enterContext(patch.object(w, "VISTA_MODEL", "proof-model"))
        uid, token_hash = w.tapis_auth.sign_in_link("ready@example.test")
        self.assertEqual(uid, self.accounts["ready"])
        verification = Request(self.api_url + "/auth/v1/verify",
                               data=json.dumps({"type": "magiclink", "token_hash": token_hash}).encode(),
                               headers={"apikey": self.browser_key, "Content-Type": "application/json"})
        with urlopen(verification, timeout=10) as response:
            token = json.load(response)["access_token"]

        def status():
            request = Request(self.api_url + "/rest/v1/prover_status?select=*&id=eq.1",
                              headers={"apikey": self.browser_key, "Authorization": f"Bearer {token}"})
            with urlopen(request, timeout=10) as response:
                row, = json.load(response)
            return row
        w.publish_status()
        first = status()
        self.assertEqual((first["serving"], first["endpoint"], first["pool"], first["model"]),
                         ("vista", "model.example.test", "local", "proof-model"))
        self.assertTrue(first["pool_online"] and first["retrieval"] and first["worker_alive_at"])
        with patch.object(w, "probe_pods", return_value=(False, "disabled")), \
             patch.object(w, "probe_local", return_value=(False, "image missing")), \
             patch.object(w, "probe_retrieval", return_value=(False, "service down")):
            w.backend_probe_thread()
        last = status()
        self.assertFalse(last["pool_online"] or last["retrieval"])
        self.assertEqual(last["pool"], "")
        self.assertIn("image missing", last["pool_detail"])
        self.assertEqual(last["retrieval_detail"], "service down")
        self.assertGreater(last["worker_alive_at"], first["worker_alive_at"])

    def test_editing_the_model_during_a_probe_leaves_the_new_setting_unchecked(self):
        w = self.worker
        user = self.accounts["ready"]
        query = "?user_id=eq." + user
        w.rest("model_keys", "POST", body={"user_id": user, "model": "old", "api_key": "local-integration-fixture-only", "spend_limit_usd": 1,
                                        "base_url": "https://gateway.example.test"})
        self.addCleanup(w.rest, "model_keys", "DELETE", query)
        def change_model(_url, _key, model):
            self.assertEqual(model, "old")
            w.rest("model_keys", "PATCH", query, {"model": "new"})
            return False, "old model unavailable"
        with patch.object(w, "safe_endpoint", return_value=None), patch.object(w, "probe_responses", side_effect=change_model):
            w.check_new_keys()
        updated, = w.rest("model_keys", "GET", query + "&select=model,checked_at,check_error")
        self.assertEqual(updated, {"model": "new", "checked_at": None, "check_error": None})
        with patch.object(w, "safe_endpoint", return_value=None), patch.object(w, "probe_responses", return_value=(True, "")) as probe:
            w.check_new_keys()
        probe.assert_called_once_with("https://gateway.example.test", "local-integration-fixture-only", "new")
        checked, = w.rest("model_keys", "GET", query + "&select=checked_at,check_error")
        self.assertTrue(checked["checked_at"])
        self.assertIsNone(checked["check_error"])

    def queue(self, name, number):
        return {"id": str(UUID(int=number)), "user_id": self.accounts[name], "created_at": "2026-01-02T13:00:00Z",
                "lean": "example : True := trivial", "theorems": ["demo"]}

    def test_prestart_worker_outcomes_reach_the_linked_project_thread(self):
        w = self.worker
        project, = w.rest("engine_projects", "POST", body={"name": "Queue results", "user_id": self.accounts["ready"]})
        pid = project["id"]
        self.addCleanup(w.rest, "engine_projects", "DELETE", "?id=eq." + pid)
        before_upgrade = []
        for number, account, outcome in [(81, "ready", "cancelled"), (82, "unapproved", "failed")]:
            request, = w.rest("project_requests", "POST", body={"project_id": pid, "user_id": self.accounts[account],
                              "workflow": "autoprove"})
            job = {**self.queue(account, number), "request_id": request["id"], "project_id": pid}
            if outcome == "cancelled":
                job["cancel_requested_at"] = w.now()
            w.api("POST", body=job)
            query = "?id=eq." + request["id"]
            w.rest("project_requests", "PATCH", query, {"job_id": job["id"]})
            self.assertIsNone(w.claim(True, {}))
            stored, = w.api("GET", "?id=eq." + job["id"])
            self.assertEqual((stored["status"], stored["started_at"]), (outcome, None))
            thread, = w.rest("project_requests", "GET", query)
            self.assertEqual((thread["status"], thread["verified"], thread["result_commit"]), (outcome, False, None))
            if outcome == "failed":
                self.assertEqual(thread["report"], stored["log"])
            before_upgrade.append((query, thread))
        # Older installations already have terminal jobs whose project requests were never updated.
        for query, _ in before_upgrade:
            w.rest("project_requests", "PATCH", query, {"status": "queued", "report": None, "verified": None})

        def apply_again(version):
            directory = self.root / "supabase/migrations"
            (directory / f"{version}_repair.sql").write_bytes((WEB / "schema-project-queue-results.sql").read_bytes())
            subprocess.run(["supabase", "--workdir", str(self.root), "migration", "up"], check=True, stdout=subprocess.DEVNULL)

        apply_again("20210101000000")
        for query, original in before_upgrade:
            repaired, = w.rest("project_requests", "GET", query)
            self.assertEqual(repaired, original)
        query, _ = before_upgrade[0]
        w.rest("project_requests", "PATCH", query, {"status": "rejected"})
        apply_again("20210101000001")
        resolved, = w.rest("project_requests", "GET", query)
        self.assertEqual(resolved["status"], "rejected")

    def test_ready_account_behind_a_page_of_waiting_jobs_is_dispatched_in_order(self):
        # Only the final two jobs have a model. Their timestamps tie and they arrived in reverse ID order.
        rows = [self.queue("waiting", n) for n in range(1, 26)] + [self.queue("ready", n) for n in (26, 27)]
        for row in rows[:25]:
            row["created_at"] = "2026-01-02T12:59:00Z"
        self.worker.rest("jobs", "POST", body=list(reversed(rows)))
        keys = {self.accounts["ready"]: {"use_when": "always"}}
        for expected in rows[25:]:
            job = self.worker.claim(False, keys)
            self.assertIsNotNone(job, "The older account has no model and cannot use this prover slot")
            self.assertEqual((job["id"], job["route"], job["lean"]),
                             (expected["id"], (self.worker.OWN, keys[self.accounts["ready"]]), expected["lean"]))
            stored, = self.worker.api("GET", "?id=eq." + job["id"])
            self.assertEqual((stored["status"], stored["pool"]), ("running", "local"))
            self.assertIsNotNone(stored["started_at"])
        waiting = self.worker.api("GET", "?status=eq.queued&select=id,started_at")
        self.assertEqual({r["id"] for r in waiting}, {r["id"] for r in rows[:25]})
        self.assertTrue(all(r["started_at"] is None for r in waiting))

    def test_one_dispatch_pass_ends_even_if_the_last_job_is_replaced(self):
        rows = [self.queue("waiting", n) for n in range(1, 27)]
        self.worker.rest("jobs", "POST", body=rows)
        new = self.queue("ready", 27)
        stream = self.worker.queued_candidates()
        first = next(stream)
        self.assertEqual(first["id"], rows[0]["id"])
        self.worker.api("DELETE", "?id=eq." + rows[-1]["id"])
        self.worker.api("POST", body=new)
        self.assertEqual([row["id"] for row in stream], [row["id"] for row in rows[1:-1]])
        job = self.worker.claim(False, {self.accounts["ready"]: {"use_when": "always"}})
        self.assertEqual(job["id"], new["id"])

    def test_two_worker_processes_compete_for_the_same_job(self):
        row = self.queue("ready", 100)
        self.worker.api("POST", body=row)
        ctx = get_context("spawn")
        barrier, answers = ctx.Barrier(2), ctx.Queue()
        workers = [ctx.Process(target=concurrent_claim, args=(barrier, answers)) for _ in range(2)]
        try:
            for process in workers:
                process.start()
            for process in workers:
                process.join(timeout=30)
                self.assertEqual(process.exitcode, 0)
            claims = [answers.get(timeout=5), answers.get(timeout=5)]
            self.assertCountEqual(claims, [None, (row["id"], "local")])
            stored, = self.worker.api("GET", "?id=eq." + row["id"])
            self.assertEqual((stored["status"], stored["pool"]), ("running", "local"))
            self.assertIsNotNone(stored["started_at"])
            self.assertIsNone(stored["finished_at"])
        finally:
            for process in workers:
                if process.is_alive():
                    process.kill()
                    process.join()
            answers.close()
            answers.join_thread()

    def test_restarting_between_claim_and_launch_releases_the_slot_and_reroutes_the_same_job(self):
        row = self.queue("ready", 150)
        self.worker.api("POST", body=row)
        job = self.worker.claim(True, {})
        self.assertEqual(self.worker.local_jobs, {row["id"]})
        stored, = self.worker.api("GET", "?id=eq." + row["id"])
        self.assertEqual((stored["id"], stored["pool"]), (job["id"], "local"))
        with patch.object(self.worker, "HERE", self.root):
            self.worker.resume(stored)
        queued, = self.worker.api("GET", "?id=eq." + row["id"])
        self.assertEqual((queued["status"], queued["started_at"], queued["pool"]), ("queued", None, None))
        self.assertEqual(self.worker.local_jobs, set())
        self.worker.backend["active"] = "tapis"
        restarted = self.worker.claim(True, {})
        self.assertEqual((restarted["id"], restarted["pool"]), (job["id"], "tapis"))
        self.assertEqual(self.worker.local_jobs, set())
        stored, = self.worker.api("GET", "?id=eq." + row["id"])
        self.assertEqual((stored["status"], stored["pool"]), ("running", "tapis"))

    def test_personal_gateway_launch_reads_both_files_and_records_a_provider_failure_once(self):
        from tests.worker_template import write_template

        checkout = self.root / "launch-fixture"
        write_template(checkout)
        script = checkout / "scripts/run.sh"
        script.parent.mkdir()
        # This process exercises the launch contract. Its deterministic provider failure
        # must travel back through the real worker, job table and personal usage transaction.
        script.write_text("""#!/bin/sh
set -eu
test "$MODEL" = fixture-model
test "$BASE_URL" = https://gateway.example/v1
test -s "$API_KEY_FILE"
mkdir "$2"
cp "$1/Main.lean" "$1/Helper.lean" "$2/"
echo "$$" > "$2/pid"
echo 'model request failed: fixture provider unavailable' > "$2/run.log"
""")
        script.chmod(0o700)
        row = self.queue("ready", 300)
        files = {"Main.lean": "import Helper\ntheorem demo : True := by sorry\n", "Helper.lean": "def helper := 42\n"}
        row["spec"] = {"primary": "Main.lean", "files": [{"path": k, "content": v} for k, v in files.items()]}
        self.worker.api("POST", body=row)
        user = self.accounts["ready"]
        self.worker.rest("model_keys", "POST", body={"user_id": user, "model": "fixture-model",
                         "base_url": "https://gateway.example/v1", "api_key": "local-integration-fixture-only",
                         "spend_limit_usd": 1, "price_input": 2, "price_output": 4})
        self.addCleanup(self.worker.rest, "model_keys", "DELETE", "?user_id=eq." + user)
        claimed = self.worker.claim(False)
        self.assertEqual((claimed["id"], claimed["route"][0]), (row["id"], self.worker.OWN))
        resolve = socket.getaddrinfo

        def fixture_dns(host, *args, **kwargs):
            return resolve("93.184.216.34" if host == "gateway.example" else host, *args, **kwargs)

        with patch.object(socket, "getaddrinfo", fixture_dns), patch.multiple(
                self.worker, EUREKA=checkout, HERE=self.root, BUILD_CACHE_DIR=self.root / "cache"):
            self.worker.run(claimed)
        attempt, = (self.root / "runs" / row["id"]).iterdir()
        for name, source in files.items():
            self.assertEqual((attempt / "run" / name).read_text(), source)
        self.assertFalse((attempt / ".model-key").exists())
        stored, = self.worker.api("GET", "?id=eq." + row["id"])
        self.assertEqual((stored["status"], stored["provider"], stored["model"]), ("failed", "own", "fixture-model"))
        self.assertIn("fixture provider unavailable", stored["log"])
        self.assertIsNotNone(stored["usage_delivery_id"])
        account, = self.worker.rest("model_keys", "GET", "?user_id=eq." + user + "&select=jobs_run,spent_usd,last_error")
        self.assertEqual((account["jobs_run"], account["spent_usd"]), (1, 0))
        self.assertIn("fixture provider unavailable", account["last_error"])

    def test_cancellation_during_the_access_check_wins_even_when_access_was_revoked(self):
        check = self.worker.tapis_auth.may_prove
        for number, name in enumerate(("ready", "unapproved"), 200):
            with self.subTest(account=name):
                row = self.queue(name, number)
                query = "?id=eq." + row["id"]
                self.worker.api("POST", body=row)

                def cancel(user_id):
                    approved = check(user_id)
                    self.assertEqual(approved, name == "ready")
                    self.worker.api("PATCH", query, {"cancel_requested_at": self.worker.now()})
                    return approved

                with patch.object(self.worker.tapis_auth, "may_prove", side_effect=cancel):
                    self.assertIsNone(self.worker.claim(True, {}))
                self.assertIsNone(self.worker.claim(True, {}))
                stored, = self.worker.api("GET", query)
                self.assertEqual(stored["status"], "cancelled")
                self.assertIsNotNone(stored["finished_at"])
                for field in ("started_at", "pool", "provider", "cost_usd"):
                    self.assertIsNone(stored[field], field)


if __name__ == "__main__":
    unittest.main()
