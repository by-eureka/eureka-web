#!/usr/bin/env python3
"""Run queued jobs from Supabase through the harness, up to MAX_JOBS at once.

    ./start.sh            (or: python3 worker.py, with the settings below)

Runs jobs with the Eureka harness, which lives in its own checkout (EUREKA_ROOT);
this never writes into that repository. Each attempt gets runs/<id>/<time>/ here, with the
problem and the run. Needs Docker access (a login shell in the docker group, or
`sg docker`) and the harness's scripts/connect-tapis.sh to have been run.
Uses only the standard library.

Where a job's model requests go:
  * VISTA (BASE_URL, API_KEY_FILE) when the deployment answers; the worker probes it every
    STATUS_EVERY seconds and publishes the result in the `prover_status` table (the site's
    status bar). When that port stops answering (it moves whenever the deployment restarts),
    VISTA through TACC's LiteLLM gateway (LITELLM_URL), which needs a Tapis token: the worker
    keeps one for TAPIS_SERVICE_USER, refreshed from the refresh token that person's
    "Sign in with Tapis" stored (tapis_auth.py).
  * DeepSeek's public API with the user's own key (table `model_keys`, schema-byok.sql) when
    VISTA is offline, or always if the user chose so. The user's spend limit is enforced: a job
    is not started once the limit is reached, and a running job is stopped when its estimated
    cost (DeepSeek's peak list prices) would cross it. With VISTA offline, jobs of users without
    a usable key simply wait in the queue.
Every finished job records the tokens its harness run used (`jobs.usage`, from the trace).
While a job runs, the trace's events are streamed into `job_events` and a summary of the
current state (turn, what the agent is doing, candidate proof) into `jobs.progress`, both
live on the site (schema-live.sql).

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
  MODEL          the model served on Vista (default DeepSeek-V4.1-Flash, as run-tapis.sh)
  LITELLM_URL    TACC's LiteLLM gateway (default https://litellm.pods.craftlab.tapis.io/v1)
  LITELLM_MODEL  VISTA's model there (default vista-gh-DeepSeek-V4.1-Flash-1017)
  TAPIS_SERVICE_USER  the Tapis username whose token the worker uses for the gateway; that
                 person signs in to the site with Tapis once. Unset: no gateway fallback
  MAX_JOBS       jobs running at once (default 16; the Tapis pool has 16 slots)
  MAX_TURNS      per agent (default 100)
  JOB_TIMEOUT    seconds before a run is stopped (default 7200)
  POLL           seconds between queue checks (default 10)
  STATUS_EVERY   seconds between VISTA and sandbox-pool probes (default 30)
  POOL_PROBE     command printing a Beam pool's status JSON, with {endpoint} (default: the
                 harness's own `beam_pool status`; empty disables the probes)
  LOCAL_POOL     1 (default) to start a Beam pool on this machine as a failsafe while the Tapis
                 pool is unreachable, and stop it again when Tapis is back; 0 to only wait
  LOCAL_WORKERS  workers in that pool, which is also how many jobs run at once on it (default 4)
  LOCAL_POOL_TOKEN_FILE  its token (default .secrets/local-pool.token, created if missing)
  RETRIEVAL      auto (default): give the agents the Lean search tools (Loogle, LeanSearch, Lean
                 Finder, premise selection, local search; tools/retrieval in the harness) whenever
                 the eureka-agent:local image exists and the retrieval service is healthy; 1 to
                 require them; 0 to never use them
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
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import tapis_auth

HERE = Path(__file__).resolve().parent
EUREKA = Path(os.environ.get("EUREKA_ROOT", Path.home() / "eureka")).resolve()
REST = os.environ.get("SUPABASE_URL", "https://oqbbhjzhxcjpbaajvvzn.supabase.co").rstrip("/") + "/rest/v1/"
URL = REST + "jobs"
SERVICE_KEY_FILE = Path(os.environ.get("SUPABASE_SERVICE_KEY_FILE", HERE / ".secrets/supabase-service.key"))
# The Vista port changes whenever the deployment restarts, so there is no default.
BASE_URL = os.environ.get("BASE_URL")
API_KEY_FILE = os.environ.get("API_KEY_FILE")
VISTA_MODEL = os.environ.get("MODEL", "DeepSeek-V4.1-Flash")
LITELLM_URL = os.environ.get("LITELLM_URL", "https://litellm.pods.craftlab.tapis.io/v1").rstrip("/")
LITELLM_MODEL = os.environ.get("LITELLM_MODEL", "vista-gh-DeepSeek-V4.1-Flash-1017")
TAPIS_SERVICE_USER = os.environ.get("TAPIS_SERVICE_USER", "")
MAX_JOBS = int(os.environ.get("MAX_JOBS", "16"))
MAX_TURNS = os.environ.get("MAX_TURNS", "100")
JOB_TIMEOUT = int(os.environ.get("JOB_TIMEOUT", "7200"))
POLL = int(os.environ.get("POLL", "10"))
STATUS_EVERY = int(os.environ.get("STATUS_EVERY", "30"))
# The sandboxes run in the Beam pool on Tapis; when it cannot be reached every job fails at
# start-up, so the worker holds jobs until it answers. The probe is the pool's own status
# command, run the way connect-tapis.sh runs it (the token passed by name, not on the command line).
POOL_PROBE = os.environ.get("POOL_PROBE", "docker run --rm --network harness-agents -w /opt/beam -e PYTHONPATH=/opt/beam "
                            "-e BEAM_POOL_TOKEN --entrypoint python3 beam-pool:local -m scripts.beam_pool status "
                            "--endpoint {endpoint}")
POOL_TOKEN_FILE = Path(os.environ.get("TAPIS_POOL_TOKEN_FILE", EUREKA / ".secrets/tapis-pool.token"))
# Failsafe: the same Beam pool on this machine (the image and packages the Tapis workers use,
# so sandboxes attach to either), started while Tapis is unreachable. Its gateway joins
# harness-agents as `gateway`, which is scripts/run.sh's default endpoint.
LOCAL_POOL = os.environ.get("LOCAL_POOL", "1") == "1"
LOCAL_WORKERS = int(os.environ.get("LOCAL_WORKERS", "4"))
LOCAL_POOL_TOKEN_FILE = Path(os.environ.get("LOCAL_POOL_TOKEN_FILE", HERE / ".secrets/local-pool.token"))
LOCAL_COMPOSE = ["docker", "compose", "-f", str(EUREKA / "lean-beam/deploy/beam-pool/compose.yaml"),
                 "-f", str(EUREKA / "harness/deploy/pool-override.yaml")]
TAPIS_ENDPOINT, LOCAL_ENDPOINT = "tapis-gateway:9000", "gateway:9000"
RETRIEVAL = os.environ.get("RETRIEVAL", "auto")
RETRIEVAL_IMAGE = "eureka-agent:local"
# Theorem names go to the harness config; keep them to plain Lean identifiers.
NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_'.!?]*$")

# The user's-own-key provider. The harness speaks DeepSeek's Responses API natively (its own
# defaults); `deepseek-flash` is DeepSeek V4.1 Flash. Prices are USD per million tokens at
# DeepSeek's peak list price (off-peak is half), so the estimate is an upper bound.
DEEPSEEK = {"provider": "deepseek", "base_url": "https://api.deepseek.com", "model": "deepseek-flash"}
PRICING = {"deepseek-flash": {"input": 0.30, "cached": 0.006, "output": 1.20}}
PRICING_NOTE = "DeepSeek peak list price (off-peak is half)"

_key = None


def service_key() -> str:
    global _key
    if _key is None:
        _key = SERVICE_KEY_FILE.read_text().strip()
    return _key


def rest(table: str, method: str, query: str = "", body=None, prefer: str = "return=representation"):
    key = service_key()
    headers = {"apikey": key, "Content-Type": "application/json", "Prefer": prefer}
    # Legacy service_role keys are JWTs and go in Authorization too; the newer
    # sb_secret_ keys are not JWTs and only go in apikey.
    if key.startswith("eyJ"):
        headers["Authorization"] = f"Bearer {key}"
    request = urllib.request.Request(
        REST + table + query, method=method, data=json.dumps(body).encode() if body is not None else None,
        headers=headers)
    with urllib.request.urlopen(request, timeout=30) as response:
        raw = response.read()
        return json.loads(raw) if raw else []


def api(method: str, query: str = "", body: dict | None = None) -> list:
    return rest("jobs", method, query, body)


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


# -- VISTA status ------------------------------------------------------------------------

# via: "direct" (BASE_URL) or "litellm" (the gateway, with a Tapis token)
vista = {"online": None, "via": "", "detail": "not checked yet", "checked": 0.0, "published": 0.0}
pool = {"active": None, "tapis": None, "tapis_detail": "not checked yet", "local": None, "local_detail": "",
        "checked": 0.0, "probing": False, "local_started": 0.0, "tapis_ok_since": 0.0}
LOCAL_HOLD = 600  # seconds Tapis must stay reachable before the local pool is stopped
local_jobs: set[str] = set()  # jobs running on the local pool (its workers are its slots)
retrieval = {"on": False, "detail": "not checked yet", "checked": 0.0}


def probe_models(base_url: str, key: str) -> tuple[bool, str]:
    """Does an OpenAI-style endpoint answer? GET /models with its key, a few seconds at most."""
    try:
        request = urllib.request.Request(base_url.rstrip("/") + "/models", headers={"Authorization": "Bearer " + key})
        with urllib.request.urlopen(request, timeout=8) as response:
            if response.status == 200:
                return True, ""
            return False, f"HTTP {response.status}"
    except urllib.error.HTTPError as error:
        return False, f"HTTP {error.code}"
    except Exception as error:
        return False, f"unreachable ({type(error).__name__}: {str(error)[:120]})"


def gateway_token(valid_for: int = 0) -> str | None:
    """The Tapis access token for the LiteLLM gateway, valid `valid_for` seconds more."""
    if not TAPIS_SERVICE_USER:
        return None
    try:
        return tapis_auth.refresh_access(TAPIS_SERVICE_USER, valid_for)
    except Exception as error:
        print("tapis token for the gateway failed:", error, flush=True)
        return None


tapis_kept = {"at": 0.0}
TAPIS_KEEP = 86400  # refresh the gateway's token daily, so its refresh token (a year, renewed
                    # on each refresh) never lapses and a revoked one shows up in the log early


def keep_tapis_token() -> None:
    if not TAPIS_SERVICE_USER or time.time() - tapis_kept["at"] < TAPIS_KEEP:
        return
    tapis_kept["at"] = time.time()
    if gateway_token(10**9) is None:  # longer than any access token: always refreshes
        print(f"tapis: no usable refresh token for {TAPIS_SERVICE_USER}; they must sign in with Tapis again",
              flush=True)


def probe_vista() -> tuple[bool, str, str]:
    """(online, via, detail): the deployment's own port first, then the LiteLLM gateway."""
    online, detail = probe_models(BASE_URL, Path(API_KEY_FILE).read_text().strip())
    if online:
        return True, "direct", ""
    detail = f"port: {detail}"
    if not TAPIS_SERVICE_USER:
        return False, "", detail
    token = gateway_token()
    if not token:
        return False, "", detail + f"; gateway: no Tapis token ({TAPIS_SERVICE_USER} must sign in with Tapis)"
    online, gateway = probe_models(LITELLM_URL, token)
    return (True, "litellm", "") if online else (False, "", detail + f"; gateway: {gateway}")


def probe_pool(endpoint: str, token_file: Path) -> tuple[bool, str]:
    """Does a Beam pool answer? Its status command prints {"ok": true, ...} when it does."""
    if not POOL_PROBE:
        return True, ""
    try:
        env = {**os.environ, "BEAM_POOL_TOKEN": token_file.read_text().strip()}
        result = subprocess.run(POOL_PROBE.format(endpoint=endpoint).split(), capture_output=True, text=True,
                                timeout=45, env=env)
        # The status JSON is the last line, on stdout or (for errors) stderr.
        lines = [l for l in (result.stdout + "\n" + result.stderr).splitlines() if l.strip()]
        line = next((l for l in reversed(lines) if l.startswith("{")), lines[-1] if lines else "")
        try:
            status = json.loads(line) if line.startswith("{") else {}
        except ValueError:
            status = {}
        # Errors look like {"ok": false, "error": {...}}; a status has "workers" with "ready" flags.
        if status.get("ok") is False or "error" in status:
            error = status.get("error") or {}
            detail = error.get("message") if isinstance(error, dict) else str(error)
            return False, detail or "error"
        workers = status.get("workers")
        if isinstance(workers, list):
            ready = sum(1 for w in workers if w.get("ready"))
            if ready:
                return True, f"{ready} of {len(workers)} workers ready"
            return False, f"{len(workers)} workers, none ready" if workers else "no workers"
        if status.get("ok"):
            return True, ""
        return False, (line or result.stderr.strip())[-160:] or "no answer"
    except subprocess.TimeoutExpired:
        return False, "status probe timed out"
    except Exception as error:
        return False, f"{type(error).__name__}: {str(error)[:120]}"


def local_token() -> str:
    if not LOCAL_POOL_TOKEN_FILE.exists():
        import secrets
        LOCAL_POOL_TOKEN_FILE.parent.mkdir(mode=0o700, exist_ok=True)
        LOCAL_POOL_TOKEN_FILE.touch(mode=0o600)
        LOCAL_POOL_TOKEN_FILE.write_text(secrets.token_hex(32) + "\n")
    return LOCAL_POOL_TOKEN_FILE.read_text().strip()


def local_compose(*args: str) -> None:
    env = {**os.environ, "BEAM_POOL_TOKEN": local_token()}
    result = subprocess.run([*LOCAL_COMPOSE, *args], capture_output=True, text=True, timeout=600, env=env)
    if result.returncode:
        raise RuntimeError(f"docker compose {' '.join(args)}: {result.stderr.strip()[-300:]}")


def local_pool_running() -> bool:
    try:
        env = {**os.environ, "BEAM_POOL_TOKEN": local_token()}
        result = subprocess.run([*LOCAL_COMPOSE, "ps", "-q", "--status", "running"], capture_output=True, text=True,
                                timeout=60, env=env)
        return bool(result.stdout.strip())
    except Exception:
        return False


def pool_probe_thread() -> None:
    before = pool["active"]
    tapis_ok, tapis_detail = probe_pool(TAPIS_ENDPOINT, POOL_TOKEN_FILE)
    pool.update(tapis=tapis_ok, tapis_detail=tapis_detail)
    if tapis_ok:
        active = "tapis"
        pool["tapis_ok_since"] = pool["tapis_ok_since"] or time.time()
        # Stop the failsafe pool (this or an earlier worker may have started it) once Tapis has
        # been back for LOCAL_HOLD and nothing runs on it.
        if LOCAL_POOL and not local_jobs and time.time() - pool["tapis_ok_since"] >= LOCAL_HOLD and local_pool_running():
            try:
                local_compose("stop")
                pool.update(local=False, local_detail="stopped: Tapis is back")
                print("local pool stopped: Tapis is back", flush=True)
            except Exception as error:
                print("stopping the local pool failed:", error, flush=True)
        elif LOCAL_POOL and pool["local"] is None and local_pool_running():
            pool["local"] = True  # found running (started by an earlier worker)
    elif LOCAL_POOL:
        pool["tapis_ok_since"] = 0.0
        if not pool["local"] and time.time() - pool["local_started"] >= 120:
            pool["local_started"] = time.time()
            print(f"Tapis pool unreachable ({tapis_detail}); starting the local pool ({LOCAL_WORKERS} workers)", flush=True)
            try:
                local_compose("up", "-d", "--scale", f"worker={LOCAL_WORKERS}")
            except Exception as error:
                print("starting the local pool failed:", error, flush=True)
        local_ok, local_detail = probe_pool(LOCAL_ENDPOINT, LOCAL_POOL_TOKEN_FILE)
        pool.update(local=local_ok, local_detail=local_detail)
        active = "local" if local_ok else None
    else:
        pool["tapis_ok_since"] = 0.0
        active = None
    pool.update(active=active, checked=time.time(), probing=False)
    if active != before:
        print("sandboxes:", active or f"none (Tapis: {tapis_detail}; local: {pool['local_detail']})", flush=True)
        publish_status()


def probe_retrieval() -> tuple[bool, str]:
    """Are the search tools usable: the agent image present and the retrieval service healthy?"""
    if RETRIEVAL == "0":
        return False, "disabled"
    try:
        if subprocess.run(["docker", "image", "inspect", RETRIEVAL_IMAGE], capture_output=True, timeout=30).returncode:
            return False, f"{RETRIEVAL_IMAGE} not built (scripts/setup-retrieval.sh)"
        ps = subprocess.run(["docker", "ps", "--filter", "name=eureka-retrieval", "--filter", "health=healthy", "-q"],
                            capture_output=True, text=True, timeout=30)
        if not ps.stdout.strip():
            return False, "retrieval service not running or not healthy"
        return True, "Loogle, LeanSearch, Lean Finder, premise selection, local search"
    except Exception as error:
        return False, f"{type(error).__name__}: {str(error)[:120]}"


def refresh_status() -> None:
    """Probe VISTA (inline, a few seconds at most) and the pool (in a thread) every
    STATUS_EVERY seconds; publish prover_status on change and at least once a minute."""
    if time.time() - vista["checked"] >= STATUS_EVERY:
        online, via, detail = probe_vista()
        changed = online != vista["online"] or via != vista["via"]
        vista.update(online=online, via=via, detail=detail, checked=time.time())
        if changed:
            print("vista", f"online ({via})" if online else f"offline: {detail}", flush=True)
        if changed or time.time() - vista["published"] >= 60:
            publish_status()
    keep_tapis_token()
    if not pool["probing"] and time.time() - pool["checked"] >= STATUS_EVERY:
        pool["probing"] = True
        threading.Thread(target=pool_probe_thread, daemon=True).start()
    if time.time() - retrieval["checked"] >= STATUS_EVERY:
        on, detail = probe_retrieval()
        if on != retrieval["on"] or retrieval["checked"] == 0:
            print("search tools:", "on" if on else f"off ({detail})", flush=True)
            retrieval.update(on=on, detail=detail, checked=time.time())
            publish_status()
        retrieval.update(checked=time.time())


def vista_online() -> bool:
    refresh_status()
    return bool(vista["online"])


def pool_available() -> str | None:
    """Which pool new jobs go to: 'tapis', 'local' (if it has a free worker), or None (wait)."""
    if pool["active"] == "local" and len(local_jobs) >= LOCAL_WORKERS:
        return None
    return pool["active"]


def pool_detail() -> str:
    if pool["active"] == "tapis":
        return f"Tapis pool: {pool['tapis_detail']}" + ("; the local failsafe pool is still up" if pool["local"] else "")
    if pool["active"] == "local":
        return f"Tapis pool: {pool['tapis_detail']}; running on this server's failsafe pool ({LOCAL_WORKERS} workers)"
    if pool["checked"] == 0:
        return "not checked yet"
    return f"Tapis pool: {pool['tapis_detail']}" + (f"; local pool: {pool['local_detail']}" if LOCAL_POOL else "")


def publish_status() -> None:
    try:
        rest("prover_status", "POST", "", {
            "id": 1, "vista_online": bool(vista["online"]), "checked_at": now(), "detail": vista["detail"],
            "pool_online": pool["active"] is not None, "pool": pool["active"] or "", "pool_detail": pool_detail(),
            "retrieval": retrieval["on"], "retrieval_detail": retrieval["detail"],
            "endpoint": re.sub(r"^https?://([^/:]+).*$", r"\1", (LITELLM_URL if vista["via"] == "litellm" else BASE_URL) or ""),
            "model": LITELLM_MODEL if vista["via"] == "litellm" else VISTA_MODEL, "vista_via": vista["via"],
            "fallback_model": DEEPSEEK["model"], "worker_alive_at": now(),
        }, prefer="resolution=merge-duplicates,return=minimal")
        vista["published"] = time.time()
    except Exception as error:
        print("publishing prover status failed:", error, flush=True)


# -- Users' own keys ---------------------------------------------------------------------

def usable_keys() -> dict:
    """user_id -> key row, for keys with budget left."""
    try:
        rows = rest("model_keys", "GET", f"?provider=eq.{DEEPSEEK['provider']}"
                    "&select=user_id,api_key,model,spend_limit_usd,spent_usd,use_when")
    except Exception as error:
        print("reading model keys failed:", error, flush=True)
        return {}
    return {r["user_id"]: r for r in rows if float(r["spent_usd"]) < float(r["spend_limit_usd"])}


def key_row(user_id: str) -> dict | None:
    rows = rest("model_keys", "GET", f"?provider=eq.{DEEPSEEK['provider']}&user_id=eq.{user_id}"
                "&select=user_id,api_key,model,spend_limit_usd,spent_usd,use_when")
    return rows[0] if rows else None


def route_for(job: dict, online: bool, keys: dict):
    """('vista', None), ('deepseek', key row), or None when the job cannot run right now."""
    key = keys.get(job["user_id"])
    if not online:
        return (DEEPSEEK["provider"], key) if key else None
    if key and key.get("use_when") == "always":
        return (DEEPSEEK["provider"], key)
    return ("vista", None)


def cost_usd(usage: dict, model: str) -> float:
    price = PRICING.get(model)
    if not price:
        return 0.0
    cached = usage.get("cached_input_tokens", 0)
    miss = max(usage.get("input_tokens", 0) - cached, 0)
    return (miss * price["input"] + cached * price["cached"] + usage.get("output_tokens", 0) * price["output"]) / 1e6


# -- Trace reading -----------------------------------------------------------------------

USAGE_KEYS = ("input_tokens", "cached_input_tokens", "output_tokens", "reasoning_tokens")


EVENT_SKIP = {"request_start", "request_end"}   # per-try plumbing; retries and errors are kept
TRIM = {"text": 4000, "arguments": 6000, "output": 6000, "detail": 4000, "last_message": 2000,
        "note": 2000, "error": 2000, "reason": 1000, "from": 1000, "to": 1000}
CANDIDATE_LIMIT = 40000


def new_trace_state() -> dict:
    return {"offset": 0, "seq": 0, "usage": dict.fromkeys(USAGE_KEYS, 0), "turns": 0, "attempts": [],
            "run_end": None, "pending": [], "agents": {}, "tools": {}, "last_text": "", "candidate": None,
            "candidate_at": None, "last_ts": None, "submitted": set()}


def iso_ms(ts_ms) -> str:
    return datetime.fromtimestamp(int(ts_ms) / 1000, timezone.utc).isoformat()


def normalize_event(seq: int, event: dict) -> dict:
    """A job_events row: the trace event minus paths, long strings trimmed."""
    data = {k: v for k, v in event.items()
            if k not in ("event", "attempt", "ts_ms", "turn", "artifacts", "request", "candidate")}
    for key, limit in TRIM.items():
        value = data.get(key)
        if isinstance(value, str) and len(value) > limit:
            data[key] = value[:limit] + f"… [{len(value)} chars]"
    return {"seq": seq, "ts": iso_ms(event.get("ts_ms") or 0), "attempt": event.get("attempt"),
            "event": event["event"], "turn": event.get("turn"), "data": data}


def tool_summary(name: str, arguments: str, output: str) -> dict | None:
    """What a tool call found, structured for the live view (the raw output may be trimmed)."""
    try:
        if name == "lean_check":
            results = json.loads(output or "[]")
            commands = []
            for r in results if isinstance(results, list) else []:
                msgs = r.get("messages") or []
                errors = [m.get("text", "")[:400] for m in msgs if m.get("severity") == "error"]
                commands.append({"command": str(r.get("command", ""))[:300], "success": bool(r.get("success")), "errors": errors[:3]})
            return {"commands": commands[:40], "succeeded": sum(c["success"] for c in commands), "total": len(commands)}
        if name == "lean_sync":
            r = json.loads(output or "{}")
            counts = (r.get("diagnostics") or {}).get("counts") or {}
            diags = [{"line": (d.get("range") or {}).get("start", {}).get("line"), "severity": d.get("severity"),
                      "message": str(d.get("message", ""))[:400]}
                     for d in ((r.get("readiness") or {}).get("blocking_diagnostics") or [])]
            return {"errors": counts.get("error", 0), "warnings": counts.get("warning", 0), "total": counts.get("total", 0),
                    "path": r.get("path"), "diagnostics": diags[:20]}
        if name == "shell":
            m = re.search(r"--- exit status: (\d+) ---", output or "")
            return {"exit": int(m.group(1)) if m else None, "command": str(json.loads(arguments or "{}").get("command", ""))[:400]}
        if name == "write_file":
            args = json.loads(arguments or "{}")
            content = args.get("content") if isinstance(args.get("content"), str) else ""
            return {"path": args.get("path"), "bytes": len(content.encode()), "sorries": len(re.findall(r"\bsorry\b", content)),
                     "lines": content.count("\n") + 1 if content else 0}
    except (ValueError, AttributeError, TypeError):
        return None
    return None


def turn_reasoning(agent: dict, turn) -> str | None:
    """The model's reasoning for a completed turn, from the saved response-NNNN.json."""
    try:
        if not agent or not agent.get("artifacts") or not turn:
            return None
        path = Path(agent["artifacts"]) / f"response-{int(turn):04d}.json"
        if not path.is_file():
            return None
        items = json.load(path.open()).get("items") or []
        texts = [c.get("text", "") for it in items if it.get("type") == "reasoning" for c in (it.get("content") or []) if isinstance(c, dict)]
        text = "\n".join(t for t in texts if t)
        return text or None
    except (OSError, ValueError):
        return None


def note_event(state: dict, event: dict) -> None:
    """Fold one event into the live summary (agents, current activity, candidate proof)."""
    kind, attempt, ts = event.get("event"), event.get("attempt"), event.get("ts_ms")
    state["last_ts"] = ts
    if attempt and attempt != "harness":
        agent = state["agents"].setdefault(attempt, {"label": attempt, "role": "", "status": "running", "turns": 0,
                                                     "started": ts, "ended": None, "phase": "starting", "since": ts,
                                                     "tool": None, "artifacts": None, "usage": dict.fromkeys(USAGE_KEYS, 0)})
    else:
        agent = None
    if kind == "attempt_start" and agent:
        agent.update(label=event.get("label") or attempt, role=event.get("role") or "", artifacts=event.get("artifacts"),
                     phase="attaching sandbox", since=ts)
    elif kind == "model_start" and agent:
        agent.update(phase="thinking", since=ts, tool=None, turns=max(agent["turns"], int(event.get("turn") or 0)))
    elif kind == "model" and agent:
        for k in USAGE_KEYS:
            agent["usage"][k] += int((event.get("usage") or {}).get(k, 0))
        agent.update(phase="deciding", since=ts)
        if event.get("text"):
            state["last_text"] = event["text"][:2000]
    elif kind == "tool_start" and agent:
        name = event.get("name") or "tool"
        agent.update(phase="tool", tool=name, since=ts)
        state["tools"][name] = state["tools"].get(name, 0) + 1
        if name == "write_file":
            try:
                args = json.loads(event.get("arguments") or "{}")
            except ValueError:
                args = {}
            if str(args.get("path", "")).endswith("Solution.lean") and isinstance(args.get("content"), str):
                state["candidate"] = args["content"][:CANDIDATE_LIMIT]
                state["candidate_at"] = iso_ms(ts)
    elif kind == "tool" and agent:
        agent.update(phase="thinking", tool=None, since=ts)
    elif kind == "submit" and agent:
        agent.update(phase="submitted", since=ts)
        state["submitted"].add(attempt)
    elif kind == "verification_start" and agent:
        agent.update(phase="verifying", since=ts)
    elif kind == "attempt_end" and agent:
        agent.update(status=event.get("status") or "finished", phase=event.get("status") or "finished", since=ts,
                     ended=ts, turns=event.get("turns") or agent["turns"])
    elif kind == "agent_error" and agent:
        agent.update(phase="error", since=ts)
    elif kind == "request_retry" and agent:
        agent.update(phase="retrying", since=ts)


def read_trace(path: Path, state: dict) -> dict:
    """Fold the harness trace's new lines into `state` (per-turn usage, attempt summaries)."""
    if not path.exists():
        return state
    with path.open("rb") as stream:
        stream.seek(state["offset"])
        while line := stream.readline():
            if not line.endswith(b"\n"):
                break
            state["offset"] += len(line)
            state["seq"] += 1
            try:
                event = json.loads(line)
            except ValueError:
                continue
            kind = event.get("event")
            note_event(state, event)
            if kind not in EVENT_SKIP:
                row = normalize_event(state["seq"], event)
                if kind == "tool":
                    summary = tool_summary(event.get("name") or "", event.get("arguments") or "", event.get("output") or "")
                    if summary is not None:
                        row["data"]["summary"] = summary
                elif event.get("name") == "write_file" and kind in ("tool_start", "tool"):
                    # The arguments are trimmed above; keep the written file itself (the proof as
                    # it evolves) whole, within CANDIDATE_LIMIT.
                    row["data"]["summary"] = tool_summary("write_file", event.get("arguments") or "", "")
                    try:
                        content = json.loads(event.get("arguments") or "{}").get("content")
                        if isinstance(content, str):
                            row["data"]["content"] = content[:CANDIDATE_LIMIT]
                    except ValueError:
                        pass
                elif kind == "model":
                    reasoning = turn_reasoning(state["agents"].get(event.get("attempt")), event.get("turn"))
                    if reasoning:
                        row["data"]["reasoning"] = reasoning[:20000] + (f"\n… [{len(reasoning)} chars in all]" if len(reasoning) > 20000 else "")
                state["pending"].append(row)
            if kind == "model":
                state["turns"] += 1
                for k in USAGE_KEYS:
                    state["usage"][k] += int((event.get("usage") or {}).get(k, 0))
            elif kind == "attempt_end":
                state["attempts"].append({
                    "label": event.get("label"), "status": event.get("status"), "turns": event.get("turns"),
                    "termination": event.get("termination"), "usage": event.get("usage")})
            elif kind == "run_end":
                state["run_end"] = event.get("usage")
    return state


def usage_record(state: dict, model: str | None) -> dict:
    usage = dict(state["run_end"] or state["usage"])
    record = {k: int(usage.get(k, 0)) for k in USAGE_KEYS}
    record["turns"] = state["turns"]
    record["attempts"] = state["attempts"]
    if model in PRICING:
        record["cost_usd"] = round(cost_usd(record, model), 6)
        record["pricing"] = PRICING_NOTE
    return record


def stream_activity(agent: dict) -> dict:
    """What the model has streamed so far in the current turn: the newest stream-NNNN.jsonl in
    the attempt's artifacts (bytes, and whether the last delta was reasoning or output text)."""
    out = {}
    try:
        arts = Path(agent["artifacts"]) if agent.get("artifacts") else None
        if not arts or not arts.is_dir():
            return out
        streams = sorted(arts.glob("stream-*.jsonl"))
        if not streams:
            return out
        latest = streams[-1]
        size = latest.stat().st_size
        out = {"stream_bytes": size, "stream_turn": int(latest.stem.split("-")[-1])}
        with latest.open("rb") as f:
            f.seek(max(size - 65536, 0))
            tail = f.read().decode("utf-8", "replace")
        lines = tail.splitlines()[1:] if size > 65536 else tail.splitlines()
        text, last_type = [], ""
        for line in lines:
            try:
                data = json.loads(json.loads(line).get("data") or "{}")
            except ValueError:
                continue
            kind = data.get("type", "")
            if kind.endswith(".delta"):
                last_type = kind
            if kind == "response.reasoning_text.delta":
                text.append(data.get("delta", ""))
            elif kind == "response.output_text.delta":
                text.append(data.get("delta", ""))
        if "reasoning_text" in last_type:
            out["streaming"] = "reasoning"
        elif "output_text" in last_type:
            out["streaming"] = "answer"
        elif "function_call_arguments" in last_type:
            out["streaming"] = "tool call"
        joined = "".join(text)
        if joined:
            out["thinking"] = joined[-1500:]
    except OSError:
        pass
    return out


def progress_record(state: dict, model: str | None) -> dict:
    """jobs.progress: the live summary the site renders."""
    agents = []
    for attempt, a in state["agents"].items():
        row = {"attempt": attempt, "label": a["label"], "role": a["role"], "status": a["status"], "turns": a["turns"],
               "phase": a["phase"], "since": iso_ms(a["since"]) if a["since"] else None, "tool": a["tool"],
               "started": iso_ms(a["started"]) if a["started"] else None, "ended": iso_ms(a["ended"]) if a["ended"] else None,
               "usage": a["usage"]}
        if a["status"] == "running" and a["phase"] == "thinking":
            row.update(stream_activity(a))
        agents.append(row)
    usage = {k: int(state["usage"].get(k, 0)) for k in USAGE_KEYS}
    record = {"updated_at": now(), "turns": state["turns"], "usage": usage, "tools": state["tools"],
              "agents": agents, "last_text": state["last_text"], "candidate": state["candidate"],
              "candidate_at": state["candidate_at"], "events": state["seq"],
              "last_event_at": iso_ms(state["last_ts"]) if state["last_ts"] else None}
    if model in PRICING:
        record["cost_usd"] = round(cost_usd(usage, model), 6)
    return record


def push_events(job: dict, state: dict) -> None:
    """Append the trace events read since the last call to job_events (idempotent by seq)."""
    if not state["pending"]:
        return
    rows = [{"job_id": job["id"], **e} for e in state["pending"]]
    rest("job_events", "POST", "?on_conflict=job_id,seq", rows, prefer="resolution=merge-duplicates,return=minimal")
    state["pending"] = []


# -- Jobs --------------------------------------------------------------------------------

def claim(online: bool, keys: dict) -> dict | None:
    # Jobs stopped from the site before they started.
    api("PATCH", "?status=eq.queued&cancel_requested_at=not.is.null",
        {"status": "cancelled", "finished_at": now(), "log": "stopped by you before it started"})
    if online:
        queued = api("GET", "?status=eq.queued&cancel_requested_at=is.null&order=created_at.asc&limit=1")
    else:
        if not keys:
            return None
        ids = ",".join(keys)
        queued = api("GET", f"?status=eq.queued&cancel_requested_at=is.null&user_id=in.({ids})&order=created_at.asc&limit=1")
    if not queued:
        return None
    route = route_for(queued[0], online, keys)
    if route is None:
        return None
    # Conditional update: if another worker took it first, nothing is returned.
    taken = api("PATCH", f"?id=eq.{queued[0]['id']}&status=eq.queued&cancel_requested_at=is.null",
                {"status": "running", "started_at": now()})
    if not taken:
        return None
    taken[0]["route"] = route
    taken[0]["pool"] = pool["active"]
    if taken[0]["pool"] == "local":
        local_jobs.add(taken[0]["id"])
    return taken[0]


def finish(job: dict, status: str, log: str, proof: str | None = None, usage: dict | None = None) -> None:
    body = {"status": status, "finished_at": now(), "log": log[-20000:], "proof": proof}
    if usage is not None:
        body["usage"] = usage
        body["cost_usd"] = usage.get("cost_usd")
    api("PATCH", f"?id=eq.{job['id']}", body)


def tail(path: Path) -> str:
    return path.read_text(errors="replace")[-20000:] if path.exists() else ""


def run(job: dict) -> None:
    names = job["theorems"]
    if not names or not all(NAME.match(n) for n in names):
        return finish(job, "failed", "invalid theorem name")
    if "sorry" not in job["lean"]:
        return finish(job, "failed", "the file has no sorry to prove")
    provider, key = job.get("route") or ("vista", None)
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
           "BASE_URL": BASE_URL, "API_KEY_FILE": API_KEY_FILE, "MODEL": VISTA_MODEL}
    if RETRIEVAL == "1" or (RETRIEVAL == "auto" and retrieval["on"]):
        env["RETRIEVAL"] = "1"   # run.sh: --image eureka-agent:local --mcp tools/retrieval/mcp.json
    else:
        env.pop("RETRIEVAL", None)
    job["retrieval"] = env.get("RETRIEVAL") == "1"
    key_file = None
    if provider == DEEPSEEK["provider"]:
        # The user's key goes to the harness through a file only it can read, removed as
        # soon as the run has started (run.sh reads it before backgrounding the harness).
        key_file = base / ".model-key"
        key_file.touch(mode=0o600)
        key_file.write_text(key["api_key"])
        model = key.get("model") or DEEPSEEK["model"]
        env.update(BASE_URL=DEEPSEEK["base_url"], API_KEY_FILE=str(key_file), MODEL=model)
    elif vista["via"] == "litellm":
        # Through the gateway: a Tapis access token that outlives the run, handed over the same
        # way (the harness sends it as `Authorization: Bearer`, which the gateway accepts).
        token = gateway_token(JOB_TIMEOUT + 900)
        if not token:
            return finish(job, "failed", "VISTA's gateway needs a Tapis token and none could be refreshed")
        key_file = base / ".model-key"
        key_file.touch(mode=0o600)
        key_file.write_text(token)
        model = LITELLM_MODEL
        env.update(BASE_URL=LITELLM_URL, API_KEY_FILE=str(key_file), MODEL=model)
    else:
        model = VISTA_MODEL
    api("PATCH", f"?id=eq.{job['id']}", {"provider": provider, "model": model, "pool": job.get("pool"),
                                        "retrieval": job.get("retrieval", False)})
    if job.get("pool") == "local":
        # scripts/run.sh against the local pool, with the Tapis image and packages (identical).
        script = EUREKA / "scripts/run.sh"
        env.update(PACKAGES=str(EUREKA / "pool-packages-tapis"), IMAGE="eureka-tapis:local",
                   POOL_ENDPOINT=LOCAL_ENDPOINT, POOL_TOKEN_FILE=str(LOCAL_POOL_TOKEN_FILE))
    else:
        script = EUREKA / "scripts/run-tapis.sh"
    try:
        start = subprocess.run([script, problem, out], capture_output=True, text=True, env=env)
    finally:
        if key_file:
            key_file.unlink(missing_ok=True)
    if start.returncode:
        local_jobs.discard(job["id"])
        return finish(job, "failed", start.stdout + start.stderr, usage=usage_record(new_trace_state(), model))
    job["provider"], job["model"] = provider, model
    wait(job, out)


def wait(job: dict, out: Path) -> None:
    """Wait for the harness run in `out` to exit, then write back its result and usage."""
    pid = int((out / "pid").read_text())
    provider, model = job.get("provider") or "vista", job.get("model")
    metered = provider == DEEPSEEK["provider"]
    started = datetime.fromisoformat(job["started_at"]).timestamp() if job.get("started_at") else time.time()
    launched = (out / "pid").stat().st_mtime
    deadline = started + JOB_TIMEOUT
    trace = new_trace_state()
    stopped = ""
    budget_checked = 0.0
    last_progress = None

    def publish() -> None:
        nonlocal last_progress
        try:
            push_events(job, trace)
            progress = progress_record(trace, model)
            key = json.dumps({k: v for k, v in progress.items() if k != "updated_at"}, sort_keys=True)
            if key != last_progress:
                api("PATCH", f"?id=eq.{job['id']}", {"progress": progress})
                last_progress = key
        except Exception as error:
            print("job", job["id"], "live update failed:", error, flush=True)

    cancel_checked = 0.0
    cancelled = False
    while alive(pid, launched):
        read_trace(out / "trace.jsonl", trace)
        publish()
        if time.time() - cancel_checked >= 10:
            cancel_checked = time.time()
            try:
                row = api("GET", f"?id=eq.{job['id']}&select=cancel_requested_at")
                if row and row[0].get("cancel_requested_at"):
                    cancelled = True
                    stopped = "stopped by you"
            except Exception as error:
                print("job", job["id"], "cancel check failed:", error, flush=True)
        if cancelled:
            pass
        elif time.time() > deadline:
            stopped = f"stopped after {JOB_TIMEOUT // 60} minutes"
        elif metered and time.time() - budget_checked >= 30:
            budget_checked = time.time()
            try:
                row = key_row(job["user_id"])
            except Exception as error:
                print("job", job["id"], "budget check failed:", error, flush=True)
                row = {}
            if row is None:
                stopped = "stopped: you removed your model key"
            elif row and float(row["spent_usd"]) + cost_usd(trace["usage"], model) >= float(row["spend_limit_usd"]):
                stopped = (f"stopped: your spend limit of ${float(row['spend_limit_usd']):.2f} was reached "
                           f"({PRICING_NOTE})")
        if stopped:
            print("job", job["id"], stopped, flush=True)
            subprocess.run([EUREKA / "scripts/stop.sh", out])
            while alive(pid, launched):
                time.sleep(2)
            break
        time.sleep(5)
    local_jobs.discard(job["id"])
    read_trace(out / "trace.jsonl", trace)
    publish()
    usage = usage_record(trace, model)
    winners = glob.glob(str(out / "store/pool-*/results/**/winner/project/Proofs/Solution.lean"),
                        recursive=True)
    log = tail(out / "run.log")
    if stopped:
        log = (log + "\n" + stopped).strip()
    if not winners and stopped and trace["submitted"]:
        proof = reverify(job, out, trace)
        if proof:
            winners = [None]
            log += "\nThe candidate submitted before the stop was re-verified afterwards: Lean accepts it."
            return finish(job, "verified", log, proof, usage=usage) or (metered and account(job, provider, usage, None))
    if winners:
        finish(job, "verified", log, Path(winners[0]).read_text(), usage=usage)
    else:
        finish(job, "cancelled" if cancelled else "failed", log, usage=usage)
    if metered:
        error = None
        if not winners:
            # What stopped the run, for the key panel: a model error ("model request failed ...
            # 401") or a startup failure before any model call (sandbox pool unreachable).
            failed = re.search(r"model request failed[^\n]*", log) or re.search(r"attempt-\d+: (.+)", log)
            if failed:
                error = (failed.group(1) if failed.lastindex else failed.group(0))[:300]
        account(job, provider, usage, error)


def account(job: dict, provider: str, usage: dict, error: str | None) -> None:
    """Add a finished job's tokens and cost to the user's key counters."""
    try:
        rest("rpc/model_key_add_usage", "POST", "", {
            "uid": job["user_id"], "prov": provider, "input": usage["input_tokens"],
            "cached": usage["cached_input_tokens"], "output": usage["output_tokens"],
            "reasoning": usage["reasoning_tokens"], "cost": usage.get("cost_usd", 0), "error": error,
        }, prefer="return=minimal")
    except Exception as err:
        print("job", job["id"], "usage accounting failed:", err, flush=True)


EXEC_GRACE = 120  # seconds a fresh PID may still be the launch shell before it exec's the harness


def reverify(job: dict, out: Path, trace: dict) -> str | None:
    """A candidate that was submitted but whose verification the harness did not finish (stopped
    by the user, or out of time) is re-checked with the harness's own reverify.sh. Returns the
    verified proof text, or None."""
    for attempt in sorted(trace["submitted"]):
        agent = trace["agents"].get(attempt) or {}
        candidate = Path(agent["artifacts"]) / "candidate.lean" if agent.get("artifacts") else None
        if not candidate or not candidate.is_file():
            continue
        recheck = out.parent / f"recheck-{attempt}"
        if recheck.exists():
            continue
        env = {**os.environ, "PACKAGES": str(EUREKA / "pool-packages-tapis")}
        env["POOL_TOKEN_FILE"] = str(LOCAL_POOL_TOKEN_FILE if job.get("pool") == "local" else POOL_TOKEN_FILE)
        print("job", job["id"], f"re-verifying the candidate {attempt} submitted before the stop", flush=True)
        try:
            subprocess.run([EUREKA / "scripts/reverify.sh", out.parent / "problem", candidate, recheck],
                           capture_output=True, text=True, timeout=1800, env=env)
        except subprocess.TimeoutExpired:
            print("job", job["id"], "re-verification timed out", flush=True)
            continue
        winners = glob.glob(str(recheck / "store/**/winner/project/Proofs/Solution.lean"), recursive=True)
        if winners:
            return Path(winners[0]).read_text()
    return None


def alive(pid: int, started: float | None = None) -> bool:
    """Is the harness run still going? The PID must be a harness process, not an unrelated one
    that reused the number. Right after launch the PID can still be the backgrounded shell that
    has not exec'd the binary yet (seen under heavy load), so a young process gets a grace period."""
    try:
        cmdline = Path(f"/proc/{pid}/cmdline").read_bytes()
    except OSError:
        return False
    if b"harness" in cmdline:
        return True
    return started is not None and time.time() - started < EXEC_GRACE


def resume(job: dict) -> None:
    """Pick up a job left running by an earlier worker."""
    attempts = sorted((HERE / "runs" / job["id"]).glob("*/run/pid"))
    if not attempts:
        # Claimed, but the harness never started: run it again.
        api("PATCH", f"?id=eq.{job['id']}", {"status": "queued", "started_at": None, "provider": None, "model": None, "pool": None})
        print("job", job["id"], "requeued (never started)", flush=True)
        return
    print("job", job["id"], "resumed", flush=True)
    if job.get("pool") == "local":
        local_jobs.add(job["id"])
    wait(job, attempts[-1].parent)


def guarded(action, job: dict) -> None:
    """Run one job in its own thread, recording a crash as a failed job."""
    try:
        action(job)
    except Exception as error:
        local_jobs.discard(job["id"])
        print("job", job["id"], "crashed:", error, flush=True)
        try:
            finish(job, "failed", f"worker error: {error}")
        except Exception:
            pass
    print("job", job["id"], "done", flush=True)


def main() -> None:
    if not BASE_URL or not API_KEY_FILE:
        sys.exit("set BASE_URL and API_KEY_FILE (see vista.env)")
    if not Path(API_KEY_FILE).is_file():
        sys.exit(f"API_KEY_FILE {API_KEY_FILE} does not exist")
    service_key()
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
        online = vista_online()
        if len(active) < MAX_JOBS and pool_available():
            try:
                job = claim(online, usable_keys())
            except Exception as error:  # network blips shouldn't kill the worker
                print("poll failed:", error, flush=True)
        if not job:
            time.sleep(POLL)
            continue
        print("job", job["id"], job["theorems"], "via", job["route"][0], "on", job["pool"], flush=True)
        start(run, job)


if __name__ == "__main__":
    main()
