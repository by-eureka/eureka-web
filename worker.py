#!/usr/bin/env python3
"""Run queued jobs from Supabase through the harness, up to MAX_JOBS at once.

    ./start.sh            (or: python3 worker.py, with the settings below)

Runs jobs with the Eureka harness, which lives in its own checkout (EUREKA_ROOT);
this never writes into that repository. Each attempt gets runs/<id>/<time>/ here, with the
problem and the run. Needs Docker access (a login shell in the docker group, or
`sg docker`) and the harness's scripts/connect-tapis.sh to have been run.
Uses only the standard library.

Restarting the worker is safe: each harness run is its own background process,
and on start-up the worker picks back up every job still marked running. Runs
still going are watched again, finished ones are written back, and jobs that
never got as far as starting the harness go back in the queue.

Settings (environment):
  SUPABASE_URL   default the project in site/src/lib/supabase.js
  SUPABASE_SERVICE_KEY_FILE  default .secrets/supabase-service.key; bypasses RLS, keep it private
  EUREKA_ROOT    the harness checkout (default ~/eureka)
  BASE_URL       required: the current Vista endpoint (start.sh reads it from vista.env)
  API_KEY_FILE   required: that deployment's API key file (also from vista.env)
  MAX_JOBS       jobs running at once (default 16; the Tapis pool has 16 slots)
  MAX_TURNS      per agent (default 100)
  JOB_TIMEOUT    seconds before a run is stopped (default 7200)
  POLL           seconds between queue checks (default 10)
"""

import glob
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
EUREKA = Path(os.environ.get("EUREKA_ROOT", Path.home() / "eureka")).resolve()
URL = os.environ.get("SUPABASE_URL", "https://oqbbhjzhxcjpbaajvvzn.supabase.co").rstrip("/") + "/rest/v1/jobs"
KEY = Path(os.environ.get("SUPABASE_SERVICE_KEY_FILE", HERE / ".secrets/supabase-service.key")).read_text().strip()
# The Vista port changes whenever the deployment restarts, so there is no default.
try:
    BASE_URL = os.environ["BASE_URL"]
    API_KEY_FILE = os.environ["API_KEY_FILE"]
except KeyError as missing:
    sys.exit(f"set {missing.args[0]} (see vista.env)")
if not Path(API_KEY_FILE).is_file():
    sys.exit(f"API_KEY_FILE {API_KEY_FILE} does not exist")
MAX_JOBS = int(os.environ.get("MAX_JOBS", "16"))
MAX_TURNS = os.environ.get("MAX_TURNS", "100")
JOB_TIMEOUT = int(os.environ.get("JOB_TIMEOUT", "7200"))
POLL = int(os.environ.get("POLL", "10"))
# Theorem names go to the harness config; keep them to plain Lean identifiers.
NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_'.!?]*$")


def api(method: str, query: str = "", body: dict | None = None) -> list:
    headers = {"apikey": KEY, "Content-Type": "application/json", "Prefer": "return=representation"}
    # Legacy service_role keys are JWTs and go in Authorization too; the newer
    # sb_secret_ keys are not JWTs and only go in apikey.
    if KEY.startswith("eyJ"):
        headers["Authorization"] = f"Bearer {KEY}"
    request = urllib.request.Request(
        URL + query, method=method, data=json.dumps(body).encode() if body is not None else None,
        headers=headers)
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read() or b"[]")


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def claim() -> dict | None:
    queued = api("GET", "?status=eq.queued&order=created_at.asc&limit=1")
    if not queued:
        return None
    # Conditional update: if another worker took it first, nothing is returned.
    taken = api("PATCH", f"?id=eq.{queued[0]['id']}&status=eq.queued",
                {"status": "running", "started_at": now()})
    return taken[0] if taken else None


def finish(job: dict, status: str, log: str, proof: str | None = None) -> None:
    api("PATCH", f"?id=eq.{job['id']}",
        {"status": status, "finished_at": now(), "log": log[-20000:], "proof": proof})


def tail(path: Path) -> str:
    return path.read_text(errors="replace")[-20000:] if path.exists() else ""


def run(job: dict) -> None:
    names = job["theorems"]
    if not names or not all(NAME.match(n) for n in names):
        return finish(job, "failed", "invalid theorem name")
    if "sorry" not in job["lean"]:
        return finish(job, "failed", "the file has no sorry to prove")
    # One directory per attempt, so a requeued job doesn't collide with its last run.
    base = HERE / "runs" / job["id"] / datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    base.mkdir(parents=True)
    source = base / "Problem.lean"
    source.write_text(job["lean"])
    problem, out = base / "problem", base / "run"
    setup = subprocess.run([EUREKA / "scripts/new-problem.sh", source, problem, *names],
                           capture_output=True, text=True)
    if setup.returncode:
        return finish(job, "failed", setup.stdout + setup.stderr)
    env = {**os.environ, "LOGPROBS": "false", "MAX_TURNS": MAX_TURNS,
           "BASE_URL": BASE_URL, "API_KEY_FILE": API_KEY_FILE}
    start = subprocess.run([EUREKA / "scripts/run-tapis.sh", problem, out],
                           capture_output=True, text=True, env=env)
    if start.returncode:
        return finish(job, "failed", start.stdout + start.stderr)
    wait(job, out)


def wait(job: dict, out: Path) -> None:
    """Wait for the harness run in `out` to exit, then write back its result."""
    pid = int((out / "pid").read_text())
    started = datetime.fromisoformat(job["started_at"]).timestamp() if job.get("started_at") else time.time()
    deadline = started + JOB_TIMEOUT
    while alive(pid):
        if time.time() > deadline:
            subprocess.run([EUREKA / "scripts/stop.sh", out])
            while alive(pid):
                time.sleep(2)
            break
        time.sleep(5)
    winners = glob.glob(str(out / "store/pool-*/results/**/winner/project/Proofs/Solution.lean"),
                        recursive=True)
    log = tail(out / "run.log")
    if winners:
        finish(job, "verified", log, Path(winners[0]).read_text())
    else:
        finish(job, "failed", log)


def alive(pid: int) -> bool:
    # The PID must still be a harness, not an unrelated process that reused it.
    try:
        return b"harness" in Path(f"/proc/{pid}/cmdline").read_bytes()
    except OSError:
        return False


def resume(job: dict) -> None:
    """Pick up a job left running by an earlier worker."""
    attempts = sorted((HERE / "runs" / job["id"]).glob("*/run/pid"))
    if not attempts:
        # Claimed, but the harness never started: run it again.
        api("PATCH", f"?id=eq.{job['id']}", {"status": "queued", "started_at": None})
        print("job", job["id"], "requeued (never started)", flush=True)
        return
    print("job", job["id"], "resumed", flush=True)
    wait(job, attempts[-1].parent)


def guarded(action, job: dict) -> None:
    """Run one job in its own thread, recording a crash as a failed job."""
    try:
        action(job)
    except Exception as error:
        print("job", job["id"], "crashed:", error, flush=True)
        try:
            finish(job, "failed", f"worker error: {error}")
        except Exception:
            pass
    print("job", job["id"], "done", flush=True)


def main() -> None:
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    print(f"worker started; up to {MAX_JOBS} jobs at once; polling", URL, flush=True)
    active: dict[str, threading.Thread] = {}

    def start(action, job: dict) -> None:
        # Daemon threads: stopping the worker leaves harness runs going, and the
        # next worker resumes them.
        thread = threading.Thread(target=guarded, args=(action, job), daemon=True)
        active[job["id"]] = thread
        thread.start()

    while True:
        try:
            left_running = api("GET", "?status=eq.running")
            break
        except Exception as error:
            print("listing running jobs failed:", error, flush=True)
            time.sleep(POLL)
    for job in left_running:
        start(resume, job)
    while True:
        for id in [id for id, thread in active.items() if not thread.is_alive()]:
            del active[id]
        job = None
        if len(active) < MAX_JOBS:
            try:
                job = claim()
            except Exception as error:  # network blips shouldn't kill the worker
                print("poll failed:", error, flush=True)
        if not job:
            time.sleep(POLL)
            continue
        print("job", job["id"], job["theorems"], flush=True)
        start(run, job)


if __name__ == "__main__":
    main()
