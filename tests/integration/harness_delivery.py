"""Recover the packaged harness fixtures into real Supabase and read them in Chromium.

    python3 tests/integration/harness_delivery.py /path/to/exported-recovery

Use the directory written by harness_run.py --export-recovery and install the same
Supabase CLI and Chromium as the signed-in portal tests.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import urllib.request

from signed_in import authenticated_portal, local_supabase, ports, SITE


def deliver(root, settings, fixtures):
    api = settings["API_URL"]
    def request(path, *, body=None):
        data = json.dumps(body).encode() if body is not None else None
        headers = {"apikey": settings["SECRET_KEY"], "Content-Type": "application/json", "Prefer": "return=representation"}
        with urllib.request.urlopen(urllib.request.Request(api + path, data=data, headers=headers), timeout=20) as reply:
            return json.load(reply)

    account = request("/auth/v1/admin/users", body={"email": "proof-reader@example.test", "email_confirm": True})
    env = {**{k: os.environ[k] for k in ("PATH", "HOME", "TMPDIR") if k in os.environ}, "SUPABASE_URL": api, "SUPABASE_SERVICE_KEY_FILE": str(root / "service-key"),
           "BUILD_CACHE_DIR": str(root / "cache"), "EUREKA_ROOT": str(root / "offline-controller")}
    cases = []
    for case in ("autoprove", "multi-file"):
        source = fixtures / case
        expected = json.loads((source / "expected.json").read_text())
        row, = request("/rest/v1/jobs", body={**expected["job"],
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
        subprocess.run(command, check=True, timeout=30, env=env)
        saved, = request(job_query)
        assert saved["status"] == "verified" and saved["finished_at"]
        assert saved["proof"] == expected["files"][0]["content"] and saved["result_files"] == expected["files"]
        assert request(events_query) == events, "Replaying the trace must preserve the original events"
        cases.append({"id": job_id, "files": expected["files"]})
    return cases


def main(fixtures):
    port, auth_port = ports(2)
    with tempfile.TemporaryDirectory(prefix="eureka-delivery-") as temp:
        root = Path(temp)
        with local_supabase(root, f"http://127.0.0.1:{port}") as settings:
            with authenticated_portal(root, settings, port, auth_port) as browser_env:
                cases = root / "cases.json"
                cases.write_text(json.dumps(deliver(root, settings, fixtures)))
                subprocess.run(["node", "test/portal-browser.mjs", "--recovered-jobs"], cwd=SITE, check=True,
                               env={**browser_env, "EUREKA_TEST_RECOVERED_JOBS": str(cases)})


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(Path(sys.argv[1]))
