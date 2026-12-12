"""Recover the packaged harness fixtures into real Supabase and read them in Chromium.

    python3 tests/integration/harness_delivery.py /path/to/exported-recovery

Use the directory written by harness_run.py --export-recovery and install the same
Supabase CLI and Chromium as the signed-in portal tests. To replay a separate
native Lean batch, append --probe-trace /path/to/lean-check.jsonl.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from datetime import datetime, timezone
from threading import Barrier
from urllib.error import HTTPError
from uuid import uuid4

from signed_in import authenticated_portal, local_supabase, ports, service_request, SITE


def check_account_transactions(request, job, account, counters_query):
    """Exercise rollback and concurrent commits through PostgREST with one shared account."""
    def running():
        row, = request("/rest/v1/jobs", body={**job, "user_id": account, "status": "running", "provider": "own"})
        return row["id"]

    job_id = running()
    before, = request(counters_query)
    usage = {"input_tokens": 10, "cached_input_tokens": 0, "output_tokens": 5, "reasoning_tokens": 1}
    result = {"status": "cancelled", "finished_at": "2026-01-01T12:00:00Z", "log": "stopped",
              "cost_usd": 0.125, "usage": usage}
    endpoint = "/rest/v1/rpc/finish_personal_job"

    def delivery():
        return {"job_id": job_id, "delivery_id": str(uuid4()), "result": result, "model_error": None}

    invalid = delivery()
    invalid["result"] = {**result, "usage": {**usage, "input_tokens": "invalid"}}
    try:
        request(endpoint, body=invalid)
    except HTTPError as error:
        assert json.load(error)["code"] == "22P02"
    else:
        raise AssertionError("Invalid usage must roll back the terminal job write")
    stored, = request(f"/rest/v1/jobs?id=eq.{job_id}")
    assert stored["status"] == "running" and stored["finished_at"] is None
    assert request(counters_query) == [before]

    first, second = delivery(), delivery()
    second["result"] = {**result, "status": "failed", "log": "alternate result"}
    barrier = Barrier(2)
    def commit(body):
        barrier.wait(timeout=10)
        return request(endpoint, body=body)
    with ThreadPoolExecutor(max_workers=2) as pool:
        answers = list(pool.map(commit, (first, second)))
    assert sorted(answers) == [False, True]
    winner = first if answers[0] else second
    assert request(endpoint, body=winner) is True
    stored, = request(f"/rest/v1/jobs?id=eq.{job_id}")
    assert stored["usage_delivery_id"] == winner["delivery_id"] and stored["log"] == winner["result"]["log"]
    after, = request(counters_query)
    for field, amount in usage.items():
        assert after[field] == before[field] + amount
    assert after["jobs_run"] == before["jobs_run"] + 1
    assert round(after["spent_usd"] - before["spent_usd"], 6) == result["cost_usd"]

    job_id = running()
    request(f"/rest/v1/model_keys?user_id=eq.{account}", method="DELETE")
    assert request(endpoint, body=delivery()) is True
    stored, = request(f"/rest/v1/jobs?id=eq.{job_id}")
    assert stored["usage"] == usage and stored["cost_usd"] == result["cost_usd"]
    assert request(counters_query) == []


def check_shared_allowance(request, account, env):
    template = {"lean": "example : True := trivial", "theorems": ["demo"], "provider": "shared", "user_id": account}
    old = "2000-01-01T00:00:00Z"
    completed = {**template, "status": "verified", "created_at": old, "started_at": old, "finished_at": old, "cost_usd": 0.01}
    # A default PostgREST result page holds 1,000 rows.
    request("/rest/v1/jobs", body=[completed] * 1001)
    today = datetime.now(timezone.utc).isoformat()
    active, = request("/rest/v1/jobs", body={**template, "status": "running", "started_at": today, "progress": {"cost_usd": 0.70}})
    other = request("/auth/v1/admin/users", body={"email": "other-budget@example.test", "email_confirm": True})
    request("/rest/v1/jobs", body={**completed, "user_id": other["id"], "started_at": today, "finished_at": today, "cost_usd": 8})
    request("/rest/v1/jobs", body={**template, "user_id": other["id"], "status": "running", "started_at": today, "progress": {"cost_usd": 2}})
    balances = subprocess.check_output([sys.executable, "-c",
        "import json, sys, worker; print(json.dumps([worker.user_spent(sys.argv[1]), worker.shared_spent()]))",
        account], cwd=SITE.parent, env=env, text=True)
    totals = json.loads(balances)
    assert totals == [10.71, 10.70], (totals, active["id"])
    request("/rest/v1/prover_status", body={"id": 1, "serving": "shared", "user_credit_usd": 20})


def long_job_history(request, account):
    # A completed job with more Lean checks than PostgREST can return in one response.
    stamp = "2025-01-01T00:00:00Z"
    agent = {"attempt": "lead", "label": "agent-1", "turns": 1, "status": "finished"}
    job, = request("/rest/v1/jobs", body={"user_id": account, "lean": "example : True := trivial",
        "theorems": ["long_history"], "status": "failed", "started_at": stamp, "finished_at": stamp,
        "progress": {"agents": [agent]}})
    events = []
    probes = {1: "@Algebra.α₁", 1004: 'Nat.succ "bad"', 1005: "Algebra.«closed proof»"}
    for seq in range(1, 1006):
        probe = probes.get(seq, "Nat")
        succeeded = seq != 1004
        events.append({"job_id": job["id"], "seq": seq, "ts": stamp, "attempt": "lead", "turn": 1, "event": "tool",
                       "data": {"call_id": str(seq), "name": "lean_check", "summary": {"total": 1, "succeeded": int(succeeded),
                                "commands": [{"command": "#check " + probe, "success": succeeded}]}}})
    request("/rest/v1/job_events", body=events)
    return job["id"]


def replay_lean_batch(root, request, account, env, trace):
    """Replay a native batch through the worker and the signed-in job timeline."""
    for line in trace.read_text().splitlines():
        event = json.loads(line)
        if event.get("event") == "tool" and event.get("name") == "lean_check" and not event.get("error"):
            try:
                rows = json.loads(event["output"])
            except (ValueError, TypeError):
                continue  # Some older traces cut a JSON result in the middle of a command.
            if isinstance(rows, list) and any(isinstance(row, dict) and row.get("truncated") for row in rows):
                break
    else:
        return None  # Older archived runs do not contain an oversized batch.
    stamp = "2025-01-01T00:00:00Z"
    agent = {"attempt": event["attempt"], "label": "Lead", "turns": event.get("turn", 0), "status": "finished"}
    job, = request("/rest/v1/jobs", body={"user_id": account, "lean": "example : True := trivial",
        "theorems": ["native_replay"], "status": "failed", "started_at": stamp, "finished_at": stamp,
        "progress": {"agents": [agent]}})
    sample = root / "probe.jsonl"
    sample.write_text(line + "\n")
    subprocess.run([sys.executable, "-c",
        "import sys, worker; from pathlib import Path; "
        "worker.push_events({'id': sys.argv[1]}, worker.read_trace(Path(sys.argv[2]), worker.new_trace_state()))",
        job["id"], str(sample)], cwd=SITE.parent, env=env, check=True)
    stored, = request(f"/rest/v1/job_events?job_id=eq.{job['id']}&select=data")
    summary = stored["data"]["summary"]
    assert summary["total"] == 3 and summary["succeeded"] == 2 and summary["failed"] == 1 and summary["unreported"] == 0
    failed, = (row for row in summary["commands"] if row["success"] is False)
    return {"id": job["id"], "command": failed["command"], "diagnostic": failed["errors"][0]}


def deliver(root, settings, fixtures, probe_trace=None):
    api = settings["API_URL"]
    request = partial(service_request, settings)

    account = request("/auth/v1/admin/users", body={"email": "proof-reader@example.test", "email_confirm": True})
    request("/rest/v1/prover_access", body={"username": "proof_reader", "status": "approved"})
    request("/rest/v1/model_keys", body={"user_id": account["id"], "model": "fixture", "base_url": "https://example.test/v1",
            "api_key": "local-integration-fixture-only", "spend_limit_usd": 1, "price_input": 2, "price_output": 4})
    counters_query = (f"/rest/v1/model_keys?user_id=eq.{account['id']}"
                      "&select=jobs_run,input_tokens,cached_input_tokens,output_tokens,reasoning_tokens,spent_usd")
    env = {**{k: os.environ[k] for k in ("PATH", "HOME", "TMPDIR") if k in os.environ}, "SUPABASE_URL": api, "SUPABASE_SERVICE_KEY_FILE": str(root / "service-key"),
           "BUILD_CACHE_DIR": str(root / "cache"), "EUREKA_ROOT": str(root / "offline-controller")}
    cases = []
    fixture_names = ["autoprove"]
    for case in ("engine-repair", "engine-branch-repair", "engine-simplified-layout", "engine-merge", "engine-merge-type",
                 "engine-merge-simp", "engine-erasure", "engine-generated-repair", "engine-mutual-erasure",
                 "engine-unnamed-lift", "engine-lifted-project", "engine-extracted-project", "engine-scope-refutation",
                 "engine-mutual-lifting"):
        if (fixtures / case).is_dir():
            fixture_names.append(case)
    fixture_names.append("multi-file")
    for case in fixture_names:
        source = fixtures / case
        expected = json.loads((source / "expected.json").read_text())
        personal = case == "multi-file"
        row, = request("/rest/v1/jobs", body={**expected["job"], "provider": "own" if personal else "vista",
                       "status": "running", "user_id": account["id"], "cancel_requested_at": "2026-01-01T00:00:00Z"})
        job_id = row["id"]
        launch = root / "runs" / job_id / "launch"
        shutil.copytree(source / "launch", launch)
        # A process that actually exited on this runner stands in for the stopped controller.
        with subprocess.Popen([sys.executable, "-c", "pass"]) as controller:
            controller.wait(timeout=10)
            pid = launch / "run/pid"
            pid.write_text(str(controller.pid))
            os.utime(pid, (1, 1))
        command = [sys.executable, str(Path(__file__).with_name("harness_resume.py")), str(root), job_id]
        interrupted = subprocess.run([*command, "--interrupt-delivery"], env=env, timeout=30)
        assert interrupted.returncode == 75, interrupted.returncode
        job_query = f"/rest/v1/jobs?id=eq.{job_id}"
        pending, = request(job_query)
        assert pending["status"] == "running" and pending["finished_at"] is None
        events_query = f"/rest/v1/job_events?job_id=eq.{job_id}&select=seq,event&order=seq"
        events = request(events_query)
        assert any(e["event"] == "submit" for e in events)
        if personal:
            before, = request(counters_query)
            assert before["jobs_run"] == 0 and before["spent_usd"] == 0
            lost = subprocess.run([*command, "--lose-receipt"], timeout=30, env=env)
            assert lost.returncode == 76
            settled, = request(job_query)
            charged, = request(counters_query)
            assert settled["status"] == "verified" and charged["jobs_run"] == 1, (settled["status"], charged)
            usage = settled["usage"]
            final_tokens = next(event["usage"] for event in map(json.loads, (launch / "run/trace.jsonl").read_text().splitlines())
                                if event["event"] == "run_end")
            for field, amount in final_tokens.items():
                assert charged[field] == usage[field] == amount
            cost = round((2 * final_tokens["input_tokens"] + 4 * final_tokens["output_tokens"]) / 1e6, 6)
            assert cost > 0 and charged["spent_usd"] == settled["cost_usd"] == cost
            # Two replacement workers both have access to the saved run.
            with subprocess.Popen(command, env=env) as first, subprocess.Popen(command, env=env) as second:
                assert first.wait(timeout=30) == second.wait(timeout=30) == 0
            assert request(counters_query) == [charged]
            assert request(job_query)[0]["finished_at"] == settled["finished_at"]
        else:
            subprocess.run(command, check=True, timeout=30, env=env)
        saved, = request(job_query)
        assert saved["status"] == "verified" and saved["finished_at"]
        assert saved["proof"] == expected["files"][0]["content"] and saved["result_files"] == expected["files"]
        assert request(events_query) == events, "Replaying the trace must preserve the original events"
        # Each fixture has one successful edit. Use native artifacts as the oracle
        # for what the signed-in reader sees in the history of each changed file.
        raw = map(json.loads, (source / "launch/run/trace.jsonl").read_text().splitlines())
        edit, = [e for e in raw if e["event"] == "tool" and e.get("name") in ("write_file", "apply_patch") and not e["error"]]
        if edit["name"] == "write_file":
            args = json.loads(edit["arguments"])
            edits = [{"path": args["path"], "content": args["content"]}]
        else:
            paths = [f["path"] for f in expected["files"]]
            assert edit["output"] == "Updated " + ", ".join(sorted(paths))
            winner, = (source / "launch").glob("recheck-*/store/pool-*/results/**/winner/project")
            edits = [{"path": path, "content": (winner / path).read_bytes().decode()} for path in paths]
        rejected_tool = expected.get("rejected_tool")
        if rejected_tool:
            tool_events = request(f"/rest/v1/job_events?job_id=eq.{job_id}&event=eq.tool&select=data")
            error, = [row["data"] for row in tool_events if row["data"].get("name") == rejected_tool["name"]]
            assert error["error"] and {key: error[key] for key in rejected_tool} == rejected_tool, error
        cases.append({"id": job_id, "files": expected["files"], "edits": edits, "rejectedTool": rejected_tool,
                      "project": "spec" in expected["job"], "workflow": expected["job"]["workflow"]})
    check_account_transactions(request, expected["job"], account["id"], counters_query)
    check_shared_allowance(request, account["id"], env)
    batch = replay_lean_batch(root, request, account["id"], env, probe_trace or fixtures / "multi-file/launch/run/trace.jsonl")
    if probe_trace:
        assert batch, "expected a shortened native Lean batch in the supplied trace"
    return {"proofs": cases, "history": long_job_history(request, account["id"]), "batch": batch}


def main(fixtures, probe_trace=None):
    port, auth_port = ports(2)
    with tempfile.TemporaryDirectory(prefix="eureka-delivery-") as temp:
        root = Path(temp)
        with local_supabase(root, f"http://127.0.0.1:{port}", realtime=True) as settings:
            with authenticated_portal(root, settings, port, auth_port) as browser_env:
                cases = root / "cases.json"
                cases.write_text(json.dumps(deliver(root, settings, fixtures, probe_trace)))
                submission = root / "submission.json"
                with subprocess.Popen(["node", "test/portal-browser.mjs", "--recovered-jobs"], cwd=SITE,
                                      env={**browser_env, "EUREKA_TEST_RECOVERED_JOBS": str(cases),
                                           "EUREKA_TEST_SUBMISSION": str(submission)}) as browser:
                    try:
                        deadline = time.monotonic() + 120
                        while not submission.exists():
                            if browser.poll() is not None or time.monotonic() > deadline:
                                raise RuntimeError(f"Browser did not submit and cancel its job (exit {browser.poll()})")
                            time.sleep(0.1)
                        subprocess.run([sys.executable, str(Path(__file__).resolve()), "--check-cancellation", str(submission)],
                                       timeout=30, check=True, env={**browser_env, "SUPABASE_URL": settings["API_URL"],
                                       "SUPABASE_SERVICE_KEY_FILE": str(root / "service-key"), "BUILD_CACHE_DIR": str(root / "cache")})
                        if browser.wait(timeout=60) != 0:
                            raise RuntimeError("Signed-in browser did not observe the worker's final status")
                    finally:
                        if browser.poll() is None:
                            browser.kill()


if __name__ == "__main__":
    if sys.argv[1:2] == ["--check-cancellation"]:
        sys.path.insert(0, str(SITE.parent))
        import worker
        sent = json.loads(Path(sys.argv[2]).read_text())
        query = "?id=eq." + sent["id"]
        queued, = worker.api("GET", query)
        assert queued["status"] == "queued" and queued["cancel_requested_at"] and queued["started_at"] is None
        assert queued["spec"]["files"] == sent["files"] and queued["theorems"] == [sent["name"]]
        assert queued["workflow"] == "autoprove" and queued["lean"] == sent["files"][1]["content"]
        assert worker.claim(False, {}) is None
        stopped, = worker.api("GET", query)
        assert stopped["status"] == "cancelled" and stopped["finished_at"] and stopped["started_at"] is None
        assert stopped["proof"] is None and stopped["cost_usd"] is None
        print("Passed worker cancellation of the submitted project before it consumed a prover slot")
    elif len(sys.argv) == 4 and sys.argv[2] == "--probe-trace":
        main(Path(sys.argv[1]), Path(sys.argv[3]))
    elif len(sys.argv) == 2:
        main(Path(sys.argv[1]))
    else:
        sys.exit(__doc__)
