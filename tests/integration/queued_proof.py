"""Follow one authenticated portal submission through the Web worker and the native verifier.

Run on Linux with a built harness checkout, its matching HARNESS_IMAGE and HARNESS_PACKAGES,
Supabase CLI and Chromium: python3 tests/integration/queued_proof.py /path/to/harness.
Pass --prepare-only to check the submitted files with the worker input builder and the harness compiler.
"""
import json
import os
from contextlib import contextmanager, nullcontext
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
from threading import Thread
import time
from uuid import UUID

from signed_in import SITE, WEB, authenticated_portal, local_supabase, ports, project_service, service_request

sys.path.insert(0, str(WEB))
import harness_jobs

MODEL = "queued-proof-fixture"
PROOF = "import algebra.Helper\n\ntheorem queued_from_browser : helper = 2 := by rfl\n"


@contextmanager
def model_server(controller):
    sys.path.insert(0, str(controller / "harness/tests"))
    from lifecycle import Model, call

    class Provider(Model):
        def do_GET(self):
            if self.path != "/models":
                return self.send_error(404)
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"data": [{"id": MODEL}]}).encode())

    with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server:
        server.errors = []
        server.turns = 0

        def respond(body):
            assert body["model"] == MODEL
            server.turns += 1
            if server.turns == 1:
                return [call("lean_check", {"text": "example : 1 + 1 = 2 := rfl"})]
            assert server.turns == 2
            result = [i["output"] for i in body["input"] if i.get("type") == "function_call_output"][-1]
            assert json.loads(result)[0]["success"]
            return [call("write_file", {"path": "Main.lean", "content": PROOF}), call("submit", {})]

        server.respond = respond
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join()


def check_result(root, job, submitted, events):
    job_id = submitted["id"]
    observed = json.loads((root / "observed.json").read_text())
    assert observed["id"] == job["id"] == job_id
    assert job["status"] == "verified" and job["started_at"] and job["finished_at"], job_id
    assert job["model"] == MODEL and job["provider"] == "vista" and job["pool"] == "local", job_id
    assert job["usage"]["input_tokens"] == 22 and job["usage"]["output_tokens"] == 14, job_id
    entered = {f["path"]: f["content"] for f in submitted["files"]}
    expected = {"Main.lean": PROOF, "algebra/Helper.lean": entered["algebra/Helper.lean"]}
    assert job["lean"] == entered["Main.lean"] != PROOF and job["proof"] == PROOF
    assert job["spec"]["files"] == submitted["files"] and job["theorems"] == [submitted["name"]]
    assert job["result_files"] == [{"path": p, "content": c} for p, c in expected.items()]
    assert len(observed["files"]) == 2 and {f["path"]: f["content"] for f in observed["files"]} == expected

    run, = (root / "worker/runs" / job_id).glob("*/run")
    pool, = (run / "store").glob("pool-*")
    receipt, = pool.glob("attempts/*/result.json")
    result = json.loads(receipt.read_text())
    assert result["workflow"] == "autoprove" and result["status"] == "verified"
    assert (receipt.parent / "verification.txt").stat().st_size > 0
    winner, = pool.glob("results/**/winner/project")
    for path, content in expected.items():
        assert (winner / path).read_bytes() == content.encode(), (job_id, path)
    kinds = [event["event"] for event in events]
    assert kinds.index("submit") < kinds.index("verification_start") < kinds.index("attempt_end")
    print(f"Passed browser job {job_id}: claimed, checked by native Lean, and both verified files copied after reload", flush=True)


def check_prepared_modules(root, controller, queued):
    problem = root / "prepared"
    task = harness_jobs.build(queued, problem, controller)
    sources = {f["path"]: f["content"] for f in queued["spec"]["files"]}
    assert task["files"] == ["Main.lean", "algebra/Helper.lean"]
    assert task["sources"] == sources and sources["algebra/Helper.lean"] == "def helper : Nat := 2\n"
    for path, content in sources.items():
        assert (problem / path).read_bytes() == content.encode()
    assert json.loads((problem / "config.json").read_text())["theorem_names"] == queued["theorems"]
    # Run the compiler selected by the toolchain file from the real harness template.
    env = {**os.environ, "LEAN_PATH": str(problem)}
    for path in ("algebra/Helper.lean", "Main.lean", "Proofs/Challenge.lean"):
        subprocess.run(["lean", "-o", Path(path).with_suffix(".olean"), path], cwd=problem, env=env, check=True)
    (problem / "Main.lean").write_text(PROOF)
    subprocess.run(["lean", "-DwarningAsError=true", "Main.lean"], cwd=problem, env=env, check=True)
    print("Passed the worker input builder and Lean imports using the Git revision selected in Chromium", flush=True)


def exercise(root, settings, browser_env, controller, *, prepare_only):
    request = partial(service_request, settings)
    request("/rest/v1/prover_access", body={"username": "proof_reader", "status": "approved"})
    # Run the production entry point with its own on-disk run history and operator settings.
    worker_dir = root / "worker"
    worker_dir.mkdir()
    for module in ("worker.py", "project_git.py", "tapis_auth.py", "harness_jobs.py"):
        shutil.copyfile(WEB / module, worker_dir / module)
    key = root / "model-key"
    key.write_text("local-model-fixture")
    job_ready = root / "queued.json"
    command = ["node", "test/portal-browser.mjs", "--queued-proof"]
    model_context = nullcontext() if prepare_only else model_server(controller)
    with model_context as model, subprocess.Popen(command, cwd=SITE, env={
            **browser_env, "EUREKA_TEST_JOB_DIR": str(root), "EUREKA_TEST_INPUT_ONLY": "1" if prepare_only else ""}) as browser:
        try:
            deadline = time.monotonic() + 120
            while not job_ready.exists():
                if browser.poll() is not None or time.monotonic() >= deadline:
                    raise RuntimeError(f"Browser did not submit a job (exit {browser.poll()})")
                time.sleep(0.2)
            submitted = json.loads(job_ready.read_text())
            job_id = str(UUID(submitted["id"]))
            query = f"/rest/v1/jobs?id=eq.{job_id}"
            queued, = request(query)
            assert queued["status"] == "queued" and queued["started_at"] is None and queued["proof"] is None, job_id
            assert queued["theorems"] == [submitted["name"]] and queued["spec"]["files"] == submitted["files"]
            check_prepared_modules(root, controller, queued)
            if prepare_only:
                assert browser.wait(timeout=30) == 0
                return
            env = {k: os.environ[k] for k in ("HOME", "PATH", "TMPDIR", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "ELAN_HOME") if k in os.environ}
            env.update(EUREKA_ROOT=str(controller), PACKAGES=os.environ["HARNESS_PACKAGES"], BEAM_IMAGE=os.environ["HARNESS_IMAGE"],
                       SUPABASE_URL=settings["API_URL"], SUPABASE_SERVICE_KEY_FILE=str(root / "service-key"),
                       BASE_URL=f"http://127.0.0.1:{model.server_port}", API_KEY_FILE=str(key), MODEL=MODEL,
                       VERIFY_SHIM="0", TAPIS_PODS="0", RETRIEVAL="0", POLL="1", MAX_TURNS="2", JOB_TIMEOUT="300")
            with subprocess.Popen([sys.executable, "-u", worker_dir / "worker.py"], cwd=worker_dir,
                                  env=env, start_new_session=True) as worker:
                try:
                    deadline = time.monotonic() + 335
                    while True:
                        row, = request(query + "&select=id,status")
                        if row["status"] == "verified":
                            break
                        if row["status"] not in ("queued", "running") or time.monotonic() >= deadline:
                            failed, = request(query)
                            raise AssertionError(f"Job {job_id} ended or timed out in {row['status']}: {(failed['log'] or '')[-1500:]}")
                        if worker.poll() is not None or browser.poll() is not None or model.errors:
                            raise RuntimeError(f"Job {job_id}: worker={worker.poll()}, browser={browser.poll()}, model={model.errors}")
                        time.sleep(1)
                    assert browser.wait(timeout=45) == 0, job_id
                    assert model.turns == 2 and not model.errors, job_id
                    job, = request(query)
                    events = request(f"/rest/v1/job_events?job_id=eq.{job_id}&select=seq,event&order=seq")
                    check_result(root, job, submitted, events)
                finally:
                    # Include the background run.sh controller if an assertion interrupts the test.
                    try:
                        os.killpg(worker.pid, signal.SIGTERM)
                    except ProcessLookupError:
                        pass
                    worker.wait(timeout=15)
        finally:
            if browser.poll() is None:
                browser.kill()


def main(controller, *, prepare_only=False):
    portal_port, auth_port, repo_port = ports(3)
    with tempfile.TemporaryDirectory(prefix="eureka-queued-proof-") as temp:
        root = Path(temp)
        with local_supabase(root, f"http://127.0.0.1:{portal_port}", realtime=True) as settings:
            with authenticated_portal(root, settings, portal_port, auth_port) as browser_env:
                with project_service(root, settings, browser_env, repo_port) as (env, _):
                    exercise(root, settings, env, controller, prepare_only=prepare_only)


if __name__ == "__main__":
    if len(sys.argv) != 2 and not (len(sys.argv) == 3 and sys.argv[2] == "--prepare-only"):
        sys.exit(__doc__)
    main(Path(sys.argv[1]).resolve(), prepare_only=len(sys.argv) == 3)
