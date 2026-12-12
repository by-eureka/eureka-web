#!/usr/bin/env python3
"""Run queued jobs from Supabase through the Eureka harness, up to MAX_JOBS at once.

    ./start.sh            (or: python3 worker.py, with the settings below)

Runs jobs with the stable harness, which lives in its own checkout (EUREKA_ROOT, ~/eureka-stable);
this never writes into that repository. Each attempt gets runs/<id>/<time>/ here, with the
problem template and the run. Uses only the standard library.

What a job is (schema-workflows.sql, harness_jobs.py): one of the harness's Lean workflows
(autoprove, prove, disprove, checkpoint; draft, formalize, autoformalize; review, diagnose,
learn; refactor, golf) on one Lean file or a project of several, optionally with an informal
prompt and a paper (pasted, or fetched from arXiv). It ends `verified` (Lean's kernel
accepted the files), `reported` (the workflow handed back a report and a candidate), `failed`
or `cancelled`.

Where a job's model requests go. Each account chooses its own model: a gateway (any endpoint
that speaks OpenAI's Responses API, which is what the harness sends: `POST <base_url>/responses`),
a model of that gateway and the account's own key (table `model_keys`, schema-models.sql). The
service itself names no provider and has no model unless the operator configures one:
  * the account's own gateway, model and key if it chose "always" (the default);
  * a model the operator provides for everyone, if SHARED_KEY_FILE exists (SHARED_BASE_URL,
    SHARED_MODEL): each account gets SHARED_USER_LIMIT_USD of it in all; past that a job is
    stopped and new ones need the account's own key;
  * VISTA (BASE_URL, API_KEY_FILE; or TACC's LiteLLM gateway with a Tapis token) when it
    answers, if it is configured;
  * otherwise the account's own key; without one the job waits.
A gateway a person names is called only if it is https and resolves to public addresses
(safe_endpoint), and a new or changed setting is tried once with one short request, so the
person sees at once whether the key, the model and the gateway work (check_new_keys).
`prover_status` (the site's status bar) says which credentials are serving and why.

Where the sandboxes run: every proof agent (each lead and each helper) gets its own sandbox
with its own Beam server.
  * a TACC pod per agent (the harness's --tapis-backend) when the operator's TACC account is
    connected (tapis_auth.py: /auth/tapis/login?for=pods) and the Pods API answers;
  * otherwise a Docker container per agent on this server (LOCAL_JOBS jobs at once).
Verification (Lean's bundled comparator under Bubblewrap) always runs on this server; where
the host forbids user namespaces it runs through verify-shim/ in a container.

Every finished job records the tokens its run used (`jobs.usage`, from the trace). While a
job runs, the trace's events are streamed into `job_events` and a summary of the current
state (agents, what each is doing, the proof files as they stand) into `jobs.progress`.

Restarting the worker is safe: each harness run is its own background process, and on
start-up the worker picks back up every job still marked running.

Settings (environment; start.sh reads prover.env and, if present, vista.env):
  SUPABASE_URL   default the project in site/src/lib/supabase.js
  SUPABASE_SERVICE_KEY_FILE  default .secrets/supabase-service.key; bypasses RLS, keep it private
  EUREKA_ROOT    the stable harness checkout (default ~/eureka-stable)
  PACKAGES       its prepared Lean packages (default EUREKA_ROOT/lean-packages-stable)
  SERVE_WITH     shared: everyone's jobs on the operator's model (below); vista: VISTA first.
                 Default shared when its key file exists, else vista
  SHARED_KEY_FILE    optional: a key of the operator's for a model everyone may use (default
                 .secrets/shared-model.key; without the file there is no such model)
  SHARED_BASE_URL, SHARED_MODEL   its gateway (default https://openrouter.ai/api/v1) and model
  SHARED_PRICE_INPUT, SHARED_PRICE_CACHED, SHARED_PRICE_OUTPUT   USD per million tokens, for the
                 limits below; not needed for a gateway with a public price list (OpenRouter)
  SHARED_USER_LIMIT_USD     what one account may use of that key in all (default 5)
  SHARED_JOB_LIMIT_USD      optional: a job on that key is stopped at this estimated cost (0 = no limit)
  SHARED_DAILY_LIMIT_USD    optional: no new job starts on it past this per UTC day (0 = no limit)
  RETRIEVAL      auto (default): give agents in containers on this server the Lean search tools
                 (Loogle, LeanSearch, Lean Finder, premise selection, local search) whenever the
                 eureka-agent:stable image and the retrieval service are up; 0 for never. Pods have
                 no network, so agents in TACC pods do not get them
  BASE_URL, API_KEY_FILE, MODEL   optional: the VISTA deployment, its key file and model
  LITELLM_URL, LITELLM_MODEL, TAPIS_SERVICE_USER   VISTA through TACC's gateway (as before);
                 TAPIS_SERVICE_USER is also the TACC account the pods run under
  TAPIS_PODS     1 (default) to run sandboxes as TACC pods when possible; 0 for never
  POD_IMAGE      required for pods, a versioned debganguly/infinilean tag matching the stable harness
  POD_CPUS, POD_MEMORY_MIB, POD_SCRATCH_MIB   per pod (default 1, 8192, 4096)
  POD_PATIENCE   consecutive failed checks of the Pods API (one every STATUS_EVERY seconds) before
                 sandboxes move to this server; a single slow answer changes nothing (default 4)
  LOCAL_SANDBOXES  1 (default) to use containers on this server when pods are unavailable
  LOCAL_JOBS     jobs at once on this server's containers (default 4)
  MAX_JOBS       jobs running at once (default 8)
  MAX_TURNS      per agent (default 100)
  JOB_TIMEOUT    seconds before a run is stopped (default 7200)
  POLL           seconds between queue checks (default 10)
  STATUS_EVERY   seconds between probes (default 30)
  BUILD_CACHE_DIR      where projects' compiled modules are kept between runs (default ./cache/builds,
                 one folder per project; the harness restores and refreshes them)
  BUILD_CACHE_MAX_MB   total size they may take (default 1024); past it, the projects used longest
                 ago are dropped first
  BUILD_CACHE_MAX_DAYS a project's cache unused for this long is dropped (default 30)
  VERIFY_SHIM    auto (default): use verify-shim/ when the host's bwrap cannot run; 1; 0
"""

import http.client
import ipaddress
import hashlib
import json
import math
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path

import harness_jobs
import project_git
import tapis_auth
from harness_jobs import JobError

HERE = Path(__file__).resolve().parent
EUREKA = Path(os.environ.get("EUREKA_ROOT", Path.home() / "eureka-stable")).resolve()
PACKAGES = Path(os.environ.get("PACKAGES", EUREKA / "lean-packages-stable"))
REST = os.environ.get("SUPABASE_URL", "https://oqbbhjzhxcjpbaajvvzn.supabase.co").rstrip("/") + "/rest/v1/"
URL = REST + "jobs"
SERVICE_KEY_FILE = Path(os.environ.get("SUPABASE_SERVICE_KEY_FILE", HERE / ".secrets/supabase-service.key"))
# VISTA is optional now; its port changes whenever the deployment restarts, so no default.
BASE_URL = os.environ.get("BASE_URL")
API_KEY_FILE = os.environ.get("API_KEY_FILE")
VISTA_MODEL = os.environ.get("MODEL", "")   # vista.env names what the deployment serves
LITELLM_URL = os.environ.get("LITELLM_URL", "https://litellm.pods.craftlab.tapis.io/v1").rstrip("/")
LITELLM_MODEL = os.environ.get("LITELLM_MODEL", "")
TAPIS_SERVICE_USER = os.environ.get("TAPIS_SERVICE_USER", "")
MAX_JOBS = int(os.environ.get("MAX_JOBS", "8"))
MAX_TURNS = os.environ.get("MAX_TURNS", "100")
JOB_TIMEOUT = int(os.environ.get("JOB_TIMEOUT", "7200"))
POLL = int(os.environ.get("POLL", "10"))
STATUS_EVERY = int(os.environ.get("STATUS_EVERY", "30"))

# jobs.provider: whose credentials a job ran on.
OWN = "own"          # the account's own gateway, model and key (model_keys)
SHARED = "shared"    # a model the operator provides for everyone, if one is configured
SHARED_KEY_FILE = Path(os.environ.get("SHARED_KEY_FILE", HERE / ".secrets/shared-model.key"))
SHARED_BASE_URL = os.environ.get("SHARED_BASE_URL", "https://openrouter.ai/api/v1").rstrip("/")
SHARED_MODEL = os.environ.get("SHARED_MODEL", "")
SERVE_WITH = os.environ.get("SERVE_WITH") or ("shared" if SHARED_KEY_FILE.is_file() else "vista")
# Gateways with a public price list, by host: the URL of the list (OpenRouter's format).
PRICE_LISTS = {"openrouter.ai": "https://openrouter.ai/api/v1/models"}
KEY_COLUMNS = "user_id,api_key,base_url,model,spend_limit_usd,spent_usd,use_when,price_input,price_cached,price_output"
SHARED_USER_LIMIT = float(os.environ.get("SHARED_USER_LIMIT_USD", "5"))
SHARED_JOB_LIMIT = float(os.environ.get("SHARED_JOB_LIMIT_USD", "0")) or float("inf")
SHARED_DAILY_LIMIT = float(os.environ.get("SHARED_DAILY_LIMIT_USD", "0")) or float("inf")
RETRIEVAL = os.environ.get("RETRIEVAL", "auto")
AGENT_IMAGE = os.environ.get("AGENT_IMAGE", "eureka-agent:stable")
RETRIEVAL_SERVICE = os.environ.get("RETRIEVAL_PROJECT", "eureka-retrieval-stable")

# Sandboxes: a TACC pod per agent, or a container per agent on this server.
TAPIS_PODS = os.environ.get("TAPIS_PODS", "1") == "1"
PODS_API = os.environ.get("PODS_API", "https://tacc.tapis.io/v3/pods")
POD_IMAGE = os.environ.get("POD_IMAGE", "")
POD_CPUS = os.environ.get("POD_CPUS", "1")
POD_MEMORY_MIB = os.environ.get("POD_MEMORY_MIB", "8192")
POD_SCRATCH_MIB = os.environ.get("POD_SCRATCH_MIB", "4096")
# The access token the harness's scripts/tapis-pod.py reads on every call; kept fresh here.
POD_TOKEN_FILE = Path(os.environ.get("POD_TOKEN_FILE", HERE / ".secrets/tacc-access.token"))
# Warm pods (start.sh runs the harness's `tapis-pod.py pool` on this directory): attempts adopt
# a pod from it, and touching `activity` keeps the pool filled.
WARM_DIR = Path(os.environ.get("WARM_DIR", HERE / "warm"))
WARM_PODS = int(os.environ.get("WARM_PODS", "0"))
BUILD_CACHE_DIR = Path(os.environ.get("BUILD_CACHE_DIR", HERE / "cache/builds"))
BUILD_CACHE_MAX = int(os.environ.get("BUILD_CACHE_MAX_MB", "1024")) * 1024 * 1024
BUILD_CACHE_DAYS = float(os.environ.get("BUILD_CACHE_MAX_DAYS", "30"))
POD_PATIENCE = int(os.environ.get("POD_PATIENCE", "4"))
LOCAL_SANDBOXES = os.environ.get("LOCAL_SANDBOXES", "1") == "1"
LOCAL_IMAGE = os.environ.get("BEAM_IMAGE", "eureka-lean:stable")
LOCAL_JOBS = int(os.environ.get("LOCAL_JOBS", "4"))
VERIFY_SHIM = os.environ.get("VERIFY_SHIM", "auto")
SHIM_DIR = HERE / "verify-shim"
SHIM_IMAGE = os.environ.get("VERIFY_IMAGE", "eureka-verify:local")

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


# -- The harness ---------------------------------------------------------------------------

def harness_info() -> tuple[str, str]:
    """('dev 8e3eca7', 'Lean 4.35.0'): the checkout's branch and commit, and its toolchain."""
    def git(*args: str) -> str:
        try:
            return subprocess.run(["git", "-C", str(EUREKA), *args], capture_output=True, text=True, timeout=20).stdout.strip()
        except Exception:
            return ""
    branch, commit = git("rev-parse", "--abbrev-ref", "HEAD"), git("rev-parse", "--short", "HEAD")
    try:
        toolchain = (EUREKA / "examples/simple/lean-toolchain").read_text().strip()
        lean = "Lean " + toolchain.split(":v")[-1] if ":v" in toolchain else toolchain
    except OSError:
        lean = ""
    return " ".join(x for x in (branch, commit) if x), lean


HARNESS, LEAN = "", ""
shim = {"on": False, "detail": ""}


def decide_shim() -> None:
    """Can Bubblewrap run on this host? If not, verification goes through verify-shim/."""
    if VERIFY_SHIM == "0":
        return
    native = False
    bwrap = shutil.which("bwrap")
    if bwrap:
        try:
            native = subprocess.run([bwrap, "--unshare-all", "--ro-bind", "/", "/", "true"], capture_output=True, timeout=20).returncode == 0
        except Exception:
            native = False
    if native and VERIFY_SHIM != "1":
        shim.update(on=False, detail="Bubblewrap on the host")
        return
    shim.update(on=True, detail=f"Bubblewrap in a {SHIM_IMAGE} container (the host forbids user namespaces)")
    try:
        if subprocess.run(["docker", "image", "inspect", SHIM_IMAGE], capture_output=True, timeout=30).returncode:
            build = subprocess.run(["docker", "build", "-q", "-t", SHIM_IMAGE, str(SHIM_DIR)], capture_output=True, text=True, timeout=900)
            if build.returncode:
                print("building the verifier image failed:", build.stderr.strip()[-300:], flush=True)
    except Exception as error:
        print("checking the verifier image failed:", error, flush=True)


def build_cache(project_id: str) -> Path:
    """The folder for a project's compiled modules, marked as used now."""
    folder = BUILD_CACHE_DIR / project_id
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.utime(folder)
    return folder


def evict_build_caches(now: float | None = None) -> list[str]:
    """Drop compiled-module caches: any unused for BUILD_CACHE_MAX_DAYS, then the ones used
    longest ago until the total is within BUILD_CACHE_MAX_MB. A dropped cache only means the
    project's next run builds its modules again. Returns the projects dropped."""
    now = now or time.time()
    entries = []
    try:
        folders = [f for f in BUILD_CACHE_DIR.iterdir() if f.is_dir()]
    except OSError:
        return []
    for folder in folders:
        try:
            size = sum(f.stat().st_size for f in folder.iterdir() if f.is_file())
            entries.append((folder.stat().st_mtime, size, folder))
        except OSError:
            continue
    entries.sort(reverse=True)   # most recently used first
    dropped, total = [], 0
    for used, size, folder in entries:
        total += size
        if now - used > BUILD_CACHE_DAYS * 86400 or total > BUILD_CACHE_MAX:
            total -= size
            shutil.rmtree(folder, ignore_errors=True)
            dropped.append(folder.name)
    return dropped


def touch_activity() -> None:
    """Someone is using the prover: the warm pool stays filled for a while longer."""
    try:
        WARM_DIR.mkdir(mode=0o700, exist_ok=True)
        (WARM_DIR / "activity").touch()
    except OSError:
        pass


def harness_env(base: Path) -> dict:
    """The environment for the harness's scripts for a job whose files live under `base`."""
    env = {**os.environ, "PACKAGES": str(PACKAGES)}
    # (DEEPSEEK_API_KEY is only the name of the variable the harness reads a bearer key from.)
    for name in ("BASE_URL", "API_KEY_FILE", "MODEL", "IMAGE", "NETWORK", "RETRIEVAL", "DEEPSEEK_API_KEY",
                 "OPENAI_API_KEY", "NO_BEARER_AUTH", "TAPIS_TOKEN", "TAPIS_TOKEN_FILE"):
        env.pop(name, None)
    if shim["on"]:
        elan = os.environ.get("ELAN_HOME", str(Path.home() / ".elan"))
        env.update(PATH=f"{SHIM_DIR}:{env.get('PATH', '')}", VERIFY_RO=f"{elan}:{PACKAGES}", VERIFY_RW=str(base),
                   VERIFY_IMAGE=SHIM_IMAGE)
    return env


# -- Status: model credentials -------------------------------------------------------------

# via: "direct" (BASE_URL) or "litellm" (the gateway, with a Tapis token)
vista = {"online": None, "via": "", "detail": "not checked yet", "checked": 0.0, "published": 0.0}
shared = {"ok": None, "detail": "not checked yet", "checked": 0.0}
retrieval = {"on": False, "detail": "not checked yet", "checked": 0.0}
backend = {"active": None, "pods": None, "pods_detail": "not checked yet", "local": None, "local_detail": "",
           "checked": 0.0, "probing": False, "pods_failures": 0}
local_jobs: set[str] = set()  # jobs whose sandboxes are containers on this server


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


def probe_vista() -> tuple[bool, str, str]:
    """(online, via, detail): the deployment's own port first, then the LiteLLM gateway."""
    if not BASE_URL or not API_KEY_FILE:
        return False, "", "not configured"
    try:
        online, detail = probe_models(BASE_URL, Path(API_KEY_FILE).read_text().strip())
    except OSError as error:
        return False, "", f"key file: {error}"
    if online:
        return True, "direct", ""
    detail = f"port: {detail}"
    if not TAPIS_SERVICE_USER or not LITELLM_MODEL:
        return False, "", detail
    token = gateway_token()
    if not token:
        return False, "", detail + f"; gateway: no Tapis token ({TAPIS_SERVICE_USER} must sign in with Tapis)"
    online, gateway = probe_models(LITELLM_URL, token)
    if online:
        # The gateway lists a model whether or not its deployment is up: ask the model itself.
        online, gateway = probe_completion(LITELLM_URL, token, LITELLM_MODEL)
    return (True, "litellm", "") if online else (False, "", detail + f"; gateway: {gateway}")


# Keep one five-minute answer per kind of probe. A new endpoint, model or key is checked immediately.
answers: dict[str, tuple[tuple, float, tuple[bool, str]]] = {}


def cached_probe(kind, url, model, key, probe):
    identity = (url.rstrip("/"), model, hashlib.sha256(key.encode()).digest())
    cached = answers.get(kind)
    if cached and cached[0] == identity and time.time() - cached[1] < 300:
        return cached[2]
    result = probe()
    answers[kind] = (identity, time.time(), result)
    return result


def probe_completion(base_url: str, key: str, model: str) -> tuple[bool, str]:
    """Does the model itself answer (one token)? Asked at most every five minutes."""
    def check():
        try:
            request = urllib.request.Request(base_url.rstrip("/") + "/chat/completions", headers={
                "Authorization": "Bearer " + key, "Content-Type": "application/json"}, data=json.dumps({
                    "model": model, "messages": [{"role": "user", "content": "ok"}], "max_tokens": 1}).encode())
            with urllib.request.urlopen(request, timeout=30) as response:
                result = (response.status == 200, "" if response.status == 200 else f"HTTP {response.status}")
        except urllib.error.HTTPError as error:
            result = (False, f"the model is listed but does not answer (HTTP {error.code})")
        except Exception as error:
            result = (False, f"the model does not answer ({type(error).__name__})")
        return result
    return cached_probe("completion", base_url, model, key, check)


def safe_endpoint(url: str) -> str | None:
    """Why this server must not call a gateway a person named, or None when it may: https, a
    plain host and path, and a host that resolves only to public addresses (never this
    machine, TACC's internal network or a cloud metadata address)."""
    try:
        parts = urllib.parse.urlsplit(url or "")
        if parts.scheme != "https" or not parts.hostname or parts.username or parts.password or parts.query or parts.fragment:
            return "the gateway must be an https:// address with no credentials, query or fragment"
        found = socket.getaddrinfo(parts.hostname, parts.port or 443, type=socket.SOCK_STREAM)
    except (ValueError, OSError):
        return "the gateway's host name does not resolve"
    for entry in found:
        if not ipaddress.ip_address(entry[4][0]).is_global:
            return "the gateway resolves to a private or local address"
    return None


def probe_responses(base_url: str, key: str, model: str) -> tuple[bool, str]:
    """Does this gateway answer the harness's kind of request (the Responses API) for this model
    with this key? One short request."""
    try:
        request = urllib.request.Request(base_url.rstrip("/") + "/responses", headers={
            "Authorization": "Bearer " + key, "Content-Type": "application/json", "User-Agent": "eureka-prover"},
            data=json.dumps({"model": model, "input": "Reply with the word ok.", "max_output_tokens": 64}).encode())
        with urllib.request.urlopen(request, timeout=60) as response:
            body = json.loads(response.read() or b"{}")
        if not isinstance(body, dict):
            return False, "the gateway returned an invalid Responses object"
        error = body.get("error")
        if error:
            message = error.get("message") if isinstance(error, dict) else None
            return False, str(message or error)[:300]
        if body.get("status") in ("failed", "cancelled") or not isinstance(body.get("output"), list):
            return False, "the gateway did not return a model response"
        return True, ""
    except urllib.error.HTTPError as error:
        try:
            said = json.loads(error.read() or b"{}")
            said = (said.get("error") or {}).get("message") if isinstance(said.get("error"), dict) else said.get("error") or said.get("message")
        except (ValueError, AttributeError):
            said = None
        hint = {401: "the gateway refused the key", 403: "the gateway refused the key", 402: "the account has no credit",
                404: "the gateway has no /responses endpoint or no such model", 429: "the gateway is rate-limiting this key"}.get(error.code, "")
        return False, f"HTTP {error.code}" + (f": {hint}" if hint else "") + (f" ({str(said)[:200]})" if said else "")
    except Exception as error:
        return False, f"could not reach the gateway ({type(error).__name__})"


price_lists: dict[str, tuple[float, dict]] = {}   # list URL -> (fetched, model id -> price)


def listed_price(base_url: str, model: str) -> dict | None:
    """The model's price from its gateway's public price list, if the gateway has one."""
    host = urllib.parse.urlsplit(base_url).hostname or ""
    url = next((u for h, u in PRICE_LISTS.items() if host == h or host.endswith("." + h)), None)
    if not url:
        return None
    cached = price_lists.get(url)
    if not cached or time.time() - cached[0] > 6 * 3600:
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "eureka-prover"}), timeout=30) as response:
                table = {}
                for entry in json.loads(response.read()).get("data", []):
                    if not isinstance(entry, dict) or not isinstance(entry.get("pricing"), dict):
                        continue
                    cost = entry["pricing"]
                    try:
                        cache_rate = cost.get("input_cache_read")
                        rates = {"input": float(cost["prompt"]) * 1e6, "output": float(cost["completion"]) * 1e6,
                                 "cached": float(cost["prompt"] if cache_rate is None else cache_rate) * 1e6}
                        if all(math.isfinite(rate) and rate >= 0 for rate in rates.values()):
                            table[entry["id"]] = rates
                    except (KeyError, TypeError, ValueError, OverflowError):
                        continue
            cached = (time.time(), table)
            price_lists[url] = cached
        except Exception as error:
            print("reading the price list of", host, "failed:", error, flush=True)
            if not cached:
                return None
    price = cached[1].get(model)
    return {**price, "note": f"estimated at {host}'s list price"} if price else None


def price_of(row: dict | None) -> dict | None:
    """USD per million tokens ({input, cached, output, note}) for an account's model setting:
    the prices the person entered, else the gateway's list price, else None (cost unknown)."""
    if not row:
        return None
    if row.get("price_input") is not None and row.get("price_output") is not None:
        cached = row.get("price_cached")
        return {"input": float(row["price_input"]), "output": float(row["price_output"]),
                "cached": float(cached if cached is not None else row["price_input"]), "note": "estimated at the prices you entered"}
    return listed_price(row.get("base_url") or "", row.get("model") or "")


def shared_price() -> dict | None:
    env = os.environ
    return price_of({"base_url": SHARED_BASE_URL, "model": SHARED_MODEL, "price_input": env.get("SHARED_PRICE_INPUT"),
                     "price_output": env.get("SHARED_PRICE_OUTPUT"), "price_cached": env.get("SHARED_PRICE_CACHED")})


def job_price(job: dict, base: Path) -> dict | None:
    """Use the launch price, including an unknown price. Older runs use the current setting."""
    if "price" in job:
        return job["price"]
    try:
        price = json.loads((base / "meta.json").read_text())["price"]
        if price is None or (isinstance(price, dict) and isinstance(price.get("note"), str)
                             and all(isinstance(price.get(k), (int, float)) for k in ("input", "cached", "output"))):
            return price
    except (OSError, ValueError, KeyError, TypeError):
        pass
    if job.get("provider") == SHARED:
        return shared_price()
    if job.get("provider") == OWN:
        try:
            return price_of(key_row(job["user_id"]))
        except Exception as error:
            print("job", job["id"], "reading the price failed:", error, flush=True)
    return None


def check_new_keys() -> None:
    """Try each new or changed model setting once (one short request to its gateway) and write
    down whether it answered, so the person sees it on the site within a moment."""
    try:
        rows = rest("model_keys", "GET", "?checked_at=is.null&select=user_id,api_key,base_url,model,updated_at&limit=5")
    except Exception as error:
        print("reading unchecked model keys failed:", error, flush=True)
        return
    for row in rows:
        problem = safe_endpoint(row["base_url"])
        if not problem:
            ok, detail = probe_responses(row["base_url"], row["api_key"], row["model"])
            problem = None if ok else detail
        try:
            version = urllib.parse.quote(row["updated_at"], safe="")
            rest("model_keys", "PATCH", f"?user_id=eq.{row['user_id']}&checked_at=is.null&updated_at=eq.{version}",
                 {"checked_at": now(), "check_error": problem}, prefer="return=minimal")
        except Exception as error:
            print("recording a key check failed:", error, flush=True)


def shared_key() -> str | None:
    try:
        return SHARED_KEY_FILE.read_text().strip() or None
    except OSError:
        return None


def today_start() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT00:00:00+00:00")


def shared_model_spend(filters: dict) -> float | None:
    try:
        return float(rest("rpc/shared_model_spend", "POST", "", filters))
    except (OSError, http.client.HTTPException, ValueError, TypeError) as error:
        print("reading shared model usage failed:", error, flush=True)
        return None


def shared_spent() -> float | None:
    """Estimated spend on the service's key today (UTC): finished jobs plus running ones."""
    return shared_model_spend({"since": today_start()})


def user_spent(user_id: str, excluding_job: str | None = None) -> float | None:
    """What an account has used of the service's key in all: finished jobs plus running ones."""
    return shared_model_spend({"account_id": user_id, "excluding_job": excluding_job})


def has_credit(user_id: str) -> bool:
    spent = user_spent(user_id)
    return spent is not None and spent < SHARED_USER_LIMIT


def probe_retrieval() -> tuple[bool, str]:
    """Are the search tools usable: the agent image present and the retrieval service healthy?"""
    if RETRIEVAL == "0":
        return False, "disabled"
    try:
        if subprocess.run(["docker", "image", "inspect", AGENT_IMAGE], capture_output=True, timeout=30).returncode:
            return False, f"{AGENT_IMAGE} not built (scripts/setup-retrieval.sh in the harness)"
        ps = subprocess.run(["docker", "ps", "--filter", f"name={RETRIEVAL_SERVICE}", "--filter", "health=healthy", "-q"],
                            capture_output=True, text=True, timeout=30)
        if not ps.stdout.strip():
            return False, "retrieval service not running or not healthy"
        return True, "Loogle, LeanSearch, Lean Finder, premise selection, local search"
    except Exception as error:
        return False, f"{type(error).__name__}: {str(error)[:120]}"


def shared_usable() -> bool:
    spent = shared_spent() if shared["ok"] else None
    return spent is not None and spent < SHARED_DAILY_LIMIT


def probe_shared() -> tuple[bool, str]:
    """Is the operator's model for everyone usable? Asked for real at most every five minutes."""
    key = shared_key()
    if not key:
        return False, "the service provides no model of its own"
    if not SHARED_MODEL:
        return False, "SHARED_MODEL is not set"
    if not shared_price():
        return False, "no price is known for the shared model (set SHARED_PRICE_INPUT and SHARED_PRICE_OUTPUT), so its limits cannot be kept"
    def check():
        ok, detail = probe_responses(SHARED_BASE_URL, key, SHARED_MODEL)
        return ok, "" if ok else f"the shared model does not answer: {detail}"
    return cached_probe("shared", SHARED_BASE_URL, SHARED_MODEL, key, check)


def serving() -> tuple[str, str]:
    """(serving, detail) for the status bar: whose credentials a new job without a key of
    its own would use right now."""
    spent = shared_spent() if shared["ok"] else 0.0
    today = "today's usage is unavailable" if spent is None else f"${spent:.2f} used by everyone today"
    budget = (f"${SHARED_USER_LIMIT:.2f} of model use per account; {today}"
              + (f" of ${SHARED_DAILY_LIMIT:.0f}" if SHARED_DAILY_LIMIT != float("inf") else ""))
    key = f"the model Eureka provides ({SHARED_MODEL})"
    if SERVE_WITH == "shared" and shared["ok"] and spent is not None:
        if spent < SHARED_DAILY_LIMIT:
            return SHARED, f"{key}; {budget}"
        if not vista["online"]:
            return "", f"{key} has reached today's budget ({budget}); jobs wait until 00:00 UTC"
    if vista["online"]:
        return "vista", f"{LITELLM_MODEL if vista['via'] == 'litellm' else VISTA_MODEL} on VISTA" + \
            (" through TACC's gateway" if vista["via"] == "litellm" else "")
    if shared["ok"] and spent is not None and spent < SHARED_DAILY_LIMIT:
        return SHARED, f"VISTA is not answering; {key}; {budget}"
    if shared_key():
        reason = today if spent is None else shared["detail"] or ("today's budget is used" if shared["ok"] else "")
        return "", f"the model Eureka provides is not usable right now ({reason or vista['detail']}); jobs run on your own model key"
    return "", "Eureka provides no model of its own; jobs run on the model, gateway and key you choose"


# -- Status: sandboxes ---------------------------------------------------------------------

def write_private(path: Path, text: str) -> None:
    try:
        if path.read_text() == text:
            return
    except OSError:
        pass
    path.parent.mkdir(mode=0o700, exist_ok=True)
    scratch = path.with_name(path.name + ".tmp")
    scratch.touch(mode=0o600)
    scratch.write_text(text)
    os.replace(scratch, path)


def pod_token() -> tuple[str | None, str]:
    """(token, detail): the operator's TACC access token for the Pods API, refreshed as
    needed and written to POD_TOKEN_FILE. A token someone placed in that file by hand is
    used until it expires."""
    token, detail = None, ""
    try:
        token, detail = tapis_auth.pods_access(1800)
    except Exception as error:
        detail = f"{type(error).__name__}: {str(error)[:120]}"
    if token:
        write_private(POD_TOKEN_FILE, token + "\n")
        return token, detail
    try:
        manual = POD_TOKEN_FILE.read_text().strip()
    except OSError:
        manual = ""
    left = tapis_auth.jwt_expiry(manual) - time.time()
    if manual and left > 600:
        return manual, f"a token placed in {POD_TOKEN_FILE.name}, valid {left / 3600:.1f} h more"
    who = TAPIS_SERVICE_USER or "the operator"
    return None, f"{detail or 'no TACC token'}: {who} connects the TACC account at /auth/tapis/login?for=pods"


def probe_pods() -> tuple[bool, str]:
    """Can agents get TACC pods? A valid token, and the Pods API answering with it."""
    if not TAPIS_PODS:
        return False, "disabled (TAPIS_PODS=0)"
    if not POD_IMAGE:
        return False, "Set POD_IMAGE to a qualified stable pod image"
    token, detail = pod_token()
    if not token:
        return False, detail
    try:
        request = urllib.request.Request(PODS_API, headers={"X-Tapis-Token": token})
        with urllib.request.urlopen(request, timeout=20) as response:
            pods = (json.loads(response.read()).get("result") or [])
        ours = sum(1 for p in pods if str(p.get("pod_id", "")).startswith("eur"))
        return True, f"one TACC pod per agent ({POD_IMAGE.split(':')[-1]}); {ours} running now"
    except urllib.error.HTTPError as error:
        return False, f"TACC Pods API: HTTP {error.code}"
    except Exception as error:
        return False, f"TACC Pods API unreachable ({type(error).__name__})"


def steady_pods(ok: bool, detail: str) -> tuple[bool, str]:
    """Pods stay the sandboxes through a slow or failed answer from the Pods API: only
    POD_PATIENCE failures in a row move work to this server, and one good answer brings it
    back. A missing or refused token is not a hiccup and counts at once."""
    if ok:
        backend["pods_failures"] = 0
        return ok, detail
    backend["pods_failures"] += 1
    hiccup = "unreachable" in detail or re.search(r"HTTP (408|429|5\d\d)", detail) is not None
    if hiccup and backend["pods"] and backend["pods_failures"] < POD_PATIENCE:
        return True, f"one TACC pod per agent; the Pods API did not answer the last {backend['pods_failures']} check(s) ({detail})"
    return False, detail


def probe_local() -> tuple[bool, str]:
    if not LOCAL_SANDBOXES:
        return False, "disabled (LOCAL_SANDBOXES=0)"
    try:
        if subprocess.run(["docker", "image", "inspect", LOCAL_IMAGE], capture_output=True, timeout=30).returncode:
            return False, f"{LOCAL_IMAGE} is not built (scripts/setup-runtime.sh in the harness)"
    except Exception as error:
        return False, f"docker: {type(error).__name__}: {str(error)[:120]}"
    if not PACKAGES.is_dir():
        return False, f"{PACKAGES} is missing"
    return True, f"one container per agent on this server, {LOCAL_JOBS} jobs at once"


def backend_probe_thread() -> None:
    before = (backend["active"], backend_detail(), retrieval["on"], retrieval["detail"])
    try:
        pods_ok, pods_detail = steady_pods(*probe_pods())
        local_ok, local_detail = probe_local()
        backend.update(pods=pods_ok, pods_detail=pods_detail, local=local_ok, local_detail=local_detail)
        active = "tapis" if pods_ok else "local" if local_ok else None
        backend.update(active=active)
        on, detail = probe_retrieval()
        if on and active == "tapis":
            detail += " (for agents in pods the tools run on this server)"
        if on != retrieval["on"] or retrieval["checked"] == 0:
            print("search tools:", "on" if on else f"off ({detail})", flush=True)
        retrieval.update(on=on, detail=detail, checked=time.time())
    finally:
        backend.update(checked=time.time(), probing=False)
    if (backend["active"], backend_detail(), retrieval["on"], retrieval["detail"]) != before:
        print("sandboxes:", backend_detail(), flush=True)
        publish_status()


def backend_available() -> str | None:
    """Where a new job's sandboxes go: 'tapis', 'local' (if a slot is free), or None (wait)."""
    active = backend["active"]
    if active == "local" and len(local_jobs) >= LOCAL_JOBS:
        return None
    return active


def backend_detail() -> str:
    if backend["checked"] == 0:
        return "not checked yet"
    if backend["active"] == "tapis":
        return backend["pods_detail"]
    if backend["active"] == "local":
        return f"{backend['local_detail']}. TACC pods: {backend['pods_detail']}"
    return f"TACC pods: {backend['pods_detail']}; this server: {backend['local_detail']}"


def refresh_status() -> None:
    """Probe the model endpoints (inline, a few seconds at most) and the sandboxes (in a
    thread) every STATUS_EVERY seconds; publish prover_status on change and once a minute."""
    changed = False
    if time.time() - vista["checked"] >= STATUS_EVERY:
        online, via, detail = probe_vista()
        if (online, via, detail) != (vista["online"], vista["via"], vista["detail"]):
            changed = True
            if BASE_URL:
                print("vista", f"online ({via})" if online else f"offline: {detail}", flush=True)
        vista.update(online=online, via=via, detail=detail, checked=time.time())
    if time.time() - shared["checked"] >= STATUS_EVERY:
        ok, detail = probe_shared()
        if (ok, detail) != (shared["ok"], shared["detail"]):
            changed = True
            print("the model the service provides:", "answers" if ok else detail, flush=True)
        shared.update(ok=ok, detail=detail, checked=time.time())
        check_new_keys()
    if changed or time.time() - vista["published"] >= 60:
        publish_status()
    if not backend["probing"] and time.time() - backend["checked"] >= STATUS_EVERY:
        backend["probing"] = True
        threading.Thread(target=backend_probe_thread, daemon=True).start()


status_write = threading.Lock()


def publish_status() -> None:
    # The model poll and the sandbox probe can publish at the same time.
    with status_write:
        try:
            serve, detail = serving()
            on_vista = serve == "vista"
            rest("prover_status", "POST", "", {
                "id": 1, "vista_online": bool(vista["online"]), "checked_at": now(), "detail": vista["detail"],
                "pool_online": backend["active"] is not None, "pool": backend["active"] or "", "pool_detail": backend_detail(),
                "retrieval": retrieval["on"], "retrieval_detail": retrieval["detail"], "user_credit_usd": SHARED_USER_LIMIT,
                "endpoint": re.sub(r"^https?://([^/:]+).*$", r"\1", ((LITELLM_URL if vista["via"] == "litellm" else BASE_URL) if on_vista else SHARED_BASE_URL if serve == SHARED else "") or ""),
                "model": (LITELLM_MODEL if vista["via"] == "litellm" else VISTA_MODEL) if on_vista else SHARED_MODEL if serve == SHARED else "",
                "vista_via": vista["via"], "fallback_model": "", "worker_alive_at": now(),
                "serving": serve, "serving_detail": detail, "harness": HARNESS, "lean": LEAN,
            }, prefer="resolution=merge-duplicates,return=minimal")
            vista["published"] = time.time()
        except Exception as error:
            vista["published"] = 0
            print("publishing prover status failed:", error, flush=True)


# -- Users' own keys and routing -----------------------------------------------------------

def usable_keys() -> dict:
    """user_id -> key row, for keys with budget left."""
    try:
        rows = rest("model_keys", "GET", f"?select={KEY_COLUMNS},check_error")
    except Exception as error:
        print("reading model keys failed:", error, flush=True)
        return {}
    # Not one whose last check failed (the person is told why on the site and fixes it there).
    return {r["user_id"]: r for r in rows
            if float(r["spent_usd"]) < float(r["spend_limit_usd"]) and r.get("base_url") and not r.get("check_error")}


def key_row(user_id: str) -> dict | None:
    rows = rest("model_keys", "GET", f"?user_id=eq.{user_id}&select={KEY_COLUMNS}")
    return rows[0] if rows else None


def route_for(job: dict, online: bool, keys: dict, service: bool = False, prefer: str | None = None):
    """(provider, key row or None), or None when the job cannot run right now.
    `online`: VISTA answers. `service`: the operator's model for everyone is usable (it answers
    and today's budget is not used up). `prefer`: SERVE_WITH."""
    prefer = prefer or SERVE_WITH
    key = keys.get(job["user_id"])
    if key and key.get("use_when") == "always":
        return (OWN, key)
    if service and prefer == "shared":
        return (SHARED, None)
    if online:
        return ("vista", None)
    if service:
        return (SHARED, None)
    return (OWN, key) if key else None


def cost_usd(usage: dict, price: dict | None) -> float:
    """Estimated cost of a run's tokens at `price` (USD per million); 0 when no price is known."""
    if not price:
        return 0.0
    cached = usage.get("cached_input_tokens", 0)
    miss = max(usage.get("input_tokens", 0) - cached, 0)
    return (miss * price["input"] + cached * price["cached"] + usage.get("output_tokens", 0) * price["output"]) / 1e6


# -- Trace reading -----------------------------------------------------------------------

USAGE_KEYS = ("input_tokens", "cached_input_tokens", "output_tokens", "reasoning_tokens")


EVENT_SKIP = {"request_start", "request_end"}   # per-try plumbing; retries and errors are kept
TRIM = {"text": 4000, "arguments": 6000, "output": 6000, "detail": 4000, "last_message": 2000,
        "note": 6000, "error": 2000, "reason": 1000, "from": 1000, "to": 1000}
CANDIDATE_LIMIT = 40000
EDITS = ("write_file", "apply_patch")
LEAD = "attempt-000001"


def new_trace_state(sources: dict | None = None) -> dict:
    return {"offset": 0, "seq": 0, "usage": dict.fromkeys(USAGE_KEYS, 0), "turns": 0, "attempts": [],
            "run_end": None, "pending": [], "agents": {}, "tools": {}, "last_text": "", "candidate": None,
            "candidate_at": None, "last_ts": None, "submitted": set(), "edited": None,
            "tracker": harness_jobs.FileTracker(sources or {})}


def iso_ms(ts_ms) -> str:
    return datetime.fromtimestamp(int(ts_ms) / 1000, timezone.utc).isoformat()


def normalize_event(seq: int, event: dict) -> dict:
    """A job_events row: the trace event minus paths, long strings trimmed."""
    data = {k: v for k, v in event.items()
            if k not in ("event", "attempt", "ts_ms", "turn", "artifacts", "request", "response", "candidate", "files")}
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
                msgs = r.get("messages")
                errors = [str(m.get("text") or m.get("message") or "")[:400] for m in (msgs if isinstance(msgs, list) else [])
                          if isinstance(m, dict) and m.get("severity") == "error"]
                verdict = r.get("success")
                command = {"command": str(r.get("command", ""))[:300], "success": verdict if isinstance(verdict, bool) else None,
                           "truncated": r.get("truncated") is True, "errors": errors[:3]}
                preview = r.get("preview", r.get("raw"))
                if isinstance(preview, str):
                    command["preview"] = preview[:400]
                commands.append(command)
            passed = sum(c["success"] is True for c in commands)
            failed = sum(c["success"] is False for c in commands)
            return {"commands": commands[:40], "succeeded": passed, "failed": failed,
                    "unreported": len(commands) - passed - failed, "total": len(commands)}
        if name == "lean_sync":
            r = json.loads(output or "{}")
            counts = (r.get("diagnostics") or {}).get("counts") or {}
            if type(counts.get("error")) is not int or counts["error"] < 0:
                return None
            diags = [{"line": (d.get("range") or {}).get("start", {}).get("line"), "severity": d.get("severity"),
                      "message": str(d.get("message", ""))[:400]}
                     for d in ((r.get("readiness") or {}).get("blocking_diagnostics") or [])]
            return {"errors": counts["error"], "warnings": counts.get("warning", 0), "total": counts.get("total", 0),
                    "path": r.get("path") or json.loads(arguments or "{}").get("path"), "diagnostics": diags[:20]}
        if name == "shell":
            m = re.search(r"--- exit status: (\d+) ---", output or "")
            return {"exit": int(m.group(1)) if m else None, "command": str(json.loads(arguments or "{}").get("command", ""))[:400]}
        if name == "write_file":
            args = json.loads(arguments or "{}")
            content = args.get("content") if isinstance(args.get("content"), str) else ""
            return {"path": args.get("path"), "bytes": len(content.encode()), "sorries": len(re.findall(r"\bsorry\b", content)),
                     "lines": content.count("\n") + 1 if content else 0}
        if name == "apply_patch":
            patch = str(json.loads(arguments or "{}").get("patch") or "")
            lines = patch.split("\n")
            return {"paths": [p for line in lines if (p := harness_jobs.patch_path(line))][:20],
                    "added": sum(1 for l in lines if l.startswith("+")), "removed": sum(1 for l in lines if l.startswith("-"))}
    except (ValueError, AttributeError, TypeError):
        return None
    return None


def request_number(event: dict) -> int | None:
    """Compaction can issue more model requests than there are proof turns."""
    number = event.get("request_number")
    if isinstance(number, int) and number > 0:
        return number
    artifact = event.get("response") or event.get("request")
    if isinstance(artifact, str):
        match = re.fullmatch(r"(?:request|response)-(\d{1,12})\.json", Path(artifact).name)
        if match:
            return int(match[1])
    turn = event.get("turn")
    return turn if isinstance(turn, int) and turn > 0 else None


def turn_reasoning(agent: dict, number: int | None) -> str | None:
    """Provider-visible reasoning and summaries in the completed request's response."""
    if not agent or not agent.get("artifacts") or not number:
        return None
    try:
        with (Path(agent["artifacts"]) / f"response-{number:04}.json").open() as response:
            data = json.load(response)
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or not isinstance(data.get("items"), list):
        return None
    texts = []
    for item in data["items"]:
        if not isinstance(item, dict) or item.get("type") != "reasoning":
            continue
        for field in ("content", "summary"):
            parts = item.get(field)
            if isinstance(parts, list):
                texts.extend(part["text"] for part in parts if isinstance(part, dict)
                             and isinstance(part.get("text"), str) and part["text"])
    return "\n".join(texts) or None


def note_event(state: dict, event: dict) -> None:
    """Fold one event into the live summary (agents, current activity, the proof files)."""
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
                     phase="starting sandbox", since=ts)
    elif kind == "model_start" and agent:
        agent.update(phase="thinking", since=ts, tool=None, request_number=request_number(event), stream_try=1, turns=max(agent["turns"], int(event.get("turn") or 0)))
    elif kind in ("model", "compaction_model") and agent:
        for k in USAGE_KEYS:
            agent["usage"][k] += int((event.get("usage") or {}).get(k, 0))
        agent.update(phase="deciding", since=ts)
        if event.get("text"):
            state["last_text"] = event["text"][:2000]
    elif kind == "tool_start" and agent:
        name = event.get("name") or "tool"
        agent.update(phase="tool", tool=name, since=ts)
        state["tools"][name] = state["tools"].get(name, 0) + 1
    elif kind == "tool" and agent:
        agent.update(phase="thinking", tool=None, since=ts, request_number=None)
        if event.get("name") in EDITS and not event.get("error"):
            changed = state["tracker"].edit(attempt, event["name"], event.get("arguments") or "")
            event["_changed"] = changed
            if changed and agent.get("role", "").lower() != "helper":
                state["edited"] = attempt
                state["candidate_at"] = iso_ms(ts)
    elif kind in ("submit", "finish", "finish_report") and agent:
        agent.update(phase={"submit": "submitted", "finish": "handed back", "finish_report": "reported"}[kind], since=ts)
        if kind == "submit":
            state["submitted"].add(attempt)
    elif kind == "verification_start" and agent:
        agent.update(phase="verifying", since=ts)
    elif kind == "compaction_start" and agent:
        agent.update(phase="compacting", since=ts)
    elif kind == "attempt_end" and agent:
        agent.update(status=event.get("status") or "finished", phase=event.get("status") or "finished", since=ts,
                     ended=ts, turns=event.get("turns") or agent["turns"])
        saved = harness_jobs.read_candidate(event.get("candidate"), list(state["tracker"].sources))
        if saved:
            state["tracker"].seed(attempt, saved)
    elif kind == "agent_error" and agent:
        agent.update(phase="error", since=ts)
    elif kind == "request_start" and agent and agent["phase"] in ("thinking", "retrying"):
        agent.update(phase="thinking", since=ts)
        if type(event.get("try")) is int and event["try"] > 0:
            agent["stream_try"] = event["try"]
    elif kind == "request_retry" and agent and agent["phase"] != "compacting":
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
            if not isinstance(event, dict) or not isinstance(event.get("event"), str):
                continue
            kind = event["event"]
            note_event(state, event)
            changed = event.pop("_changed", None)
            if kind not in EVENT_SKIP:
                row = normalize_event(state["seq"], event)
                name = event.get("name")
                if kind == "tool":
                    summary = tool_summary(name or "", event.get("arguments") or "", event.get("output") or "")
                    if summary is not None:
                        row["data"]["summary"] = summary
                    if changed:
                        # The files this edit left, whole (the proof as it evolves).
                        row["data"]["changed"] = [{**c, "content": c["content"][:CANDIDATE_LIMIT]} for c in changed]
                elif kind == "tool_start" and name in EDITS:
                    row["data"]["summary"] = tool_summary(name, event.get("arguments") or "", "")
                elif kind == "model":
                    reasoning = turn_reasoning(state["agents"].get(event.get("attempt")), request_number(event))
                    if reasoning:
                        row["data"]["reasoning"] = reasoning[:20000] + (f"\n… [{len(reasoning)} chars in all]" if len(reasoning) > 20000 else "")
                state["pending"].append(row)
            if kind == "model":
                state["turns"] += 1
            if kind in ("model", "compaction_model"):
                for k in USAGE_KEYS:
                    state["usage"][k] += int((event.get("usage") or {}).get(k, 0))
            elif kind == "attempt_end":
                state["attempts"].append({
                    "label": event.get("label"), "status": event.get("status"), "turns": event.get("turns"),
                    "termination": event.get("termination"), "usage": event.get("usage")})
            elif kind == "run_end":
                state["run_end"] = event.get("usage")
    return state


def usage_record(state: dict, price: dict | None) -> dict:
    usage = dict(state["run_end"] or state["usage"])
    record = {k: int(usage.get(k, 0)) for k in USAGE_KEYS}
    record["turns"] = state["turns"]
    record["attempts"] = state["attempts"]
    if price:
        record["cost_usd"] = round(cost_usd(record, price), 6)
        record["pricing"] = price.get("note") or "estimated"
    return record


def activity_tail(path: Path) -> tuple[int, list[bytes]]:
    """Read the last 64 KiB and discard any line cut by the size limit."""
    with path.open("rb") as stream:
        size = stream.seek(0, os.SEEK_END)
        offset = max(0, size - 65536)
        stream.seek(max(0, offset - 1))
        data = stream.read(size - stream.tell())
    if offset:
        data = data.partition(b"\n")[2]
    return size, data.splitlines()


def stream_activity(agent: dict) -> dict:
    number = agent.get("request_number")
    if not agent.get("artifacts") or not number:
        return {}
    try:
        size, lines = activity_tail(Path(agent["artifacts"]) / f"stream-{number:04}.jsonl")
    except OSError:
        return {}
    out = {"stream_bytes": size, "stream_turn": agent["turns"]}
    text = []
    current_try = agent.get("stream_try", 1)
    for line in lines:
        try:
            row = json.loads(line)
            if not isinstance(row, dict):
                continue
            row_try = row.get("try", 1)
            if type(row_try) is not int or row_try < current_try:
                continue
            if row_try > current_try:
                current_try = row_try
                text.clear()
                out.pop("streaming", None)
            data = row.get("data")
            if isinstance(data, str):
                data = json.loads(data)
        except ValueError:
            continue
        if not isinstance(data, dict):
            continue
        kind, delta = data.get("type"), data.get("delta")
        if kind in ("response.reasoning_text.delta", "response.reasoning_summary_text.delta", "response.output_text.delta"):
            if isinstance(delta, str):
                text.append(delta)
                out["streaming"] = "answer" if kind == "response.output_text.delta" else "reasoning"
        elif kind == "response.function_call_arguments.delta":
            out["streaming"] = "tool call"
    if text:
        out["thinking"] = "".join(text)[-1500:]
    return out


def sandbox_activity(agent: dict) -> dict:
    """Show the latest pod startup step until the harness records the ready time."""
    if not agent.get("artifacts"):
        return {}
    state = Path(agent["artifacts"]) / "tapis"
    try:
        pod = json.loads((state / "pod.json").read_bytes())
    except (OSError, ValueError):
        return {}
    if not isinstance(pod, dict) or not pod.get("id"):
        return {}
    out = {"pod": pod["id"]}
    try:
        runtime = json.loads((state / "runtime.json").read_bytes())
        if isinstance(runtime, dict) and runtime.get("ready_seconds") is not None:
            return {**out, "pod_ready_s": runtime["ready_seconds"]}
    except (OSError, ValueError):
        pass
    try:
        _, lines = activity_tail(state / "startup.jsonl")
    except OSError:
        return out
    for line in reversed(lines):
        try:
            step = json.loads(line)
        except ValueError:
            continue
        if isinstance(step, dict):
            detail = " · ".join(str(step[k]) for k in ("status", "phase", "message") if step.get(k))
            if detail:
                out["pod_status"] = detail[:200]
                break
    return out


def progress_files(state: dict) -> list[dict]:
    """The proof files of the lead that edited last (else the first lead), as they stand."""
    tracker = state["tracker"]
    attempt = state["edited"] or (LEAD if LEAD in state["agents"] else None)
    files = tracker.files(attempt) if attempt else tracker.sources
    unknown = tracker.unknown.get(attempt, set()) if attempt else set()
    out, room = [], 4 * CANDIDATE_LIMIT
    for path, text in files.items():
        shown = text[:min(CANDIDATE_LIMIT, max(room, 0))]
        room -= len(shown)
        out.append({"path": path, "content": shown, "sorries": len(re.findall(r"\bsorry\b", text)),
                    "lines": text.count("\n") + 1, "changed": text != tracker.sources.get(path),
                    **({"stale": True} if path in unknown else {}), **({"cut": True} if len(shown) < len(text) else {})})
    return out


def progress_record(state: dict, price: dict | None) -> dict:
    """jobs.progress: the live summary the site renders."""
    agents = []
    for attempt, a in state["agents"].items():
        row = {"attempt": attempt, "label": a["label"], "role": a["role"], "status": a["status"], "turns": a["turns"],
               "phase": a["phase"], "since": iso_ms(a["since"]) if a["since"] else None, "tool": a["tool"],
               "started": iso_ms(a["started"]) if a["started"] else None, "ended": iso_ms(a["ended"]) if a["ended"] else None,
               "usage": a["usage"]}
        row.update(sandbox_activity(a))
        if a["status"] == "running" and a["phase"] == "thinking":
            row.update(stream_activity(a))
        agents.append(row)
    usage = {k: int(state["usage"].get(k, 0)) for k in USAGE_KEYS}
    files = progress_files(state)
    edited = [f for f in files if f["changed"]]
    record = {"updated_at": now(), "turns": state["turns"], "usage": usage, "tools": state["tools"],
              "agents": agents, "last_text": state["last_text"], "files": files,
              # The primary file once the agent has touched anything (what single-file jobs show).
              "candidate": files[0]["content"] if edited and files else None,
              "candidate_at": state["candidate_at"], "events": state["seq"],
              "last_event_at": iso_ms(state["last_ts"]) if state["last_ts"] else None}
    if price:
        record["cost_usd"] = round(cost_usd(usage, price), 6)
    return record


def push_events(job: dict, state: dict) -> None:
    """Append the trace events read since the last call to job_events (idempotent by seq)."""
    while state["pending"]:
        rows = [{"job_id": job["id"], **e} for e in state["pending"][:100]]
        rest("job_events", "POST", "?on_conflict=job_id,seq", rows, prefer="resolution=merge-duplicates,return=minimal")
        del state["pending"][:100]


# -- Jobs --------------------------------------------------------------------------------

NOT_APPROVED = "Error: this account is not a TACC account approved for the prover; ask for access on the Prove page"


def queued_candidates():
    """Scan oldest first up to the initial queue boundary, even as other workers claim rows."""
    pending = "?status=eq.queued&cancel_requested_at=is.null"
    last = api("GET", pending + "&select=id,created_at&order=created_at.desc,id.desc&limit=1")
    if not last:
        return
    end = last[0]
    date, job_id = end["created_at"], end["id"]
    upper = f"or(created_at.lt.{date},and(created_at.eq.{date},id.lte.{job_id}))"
    bounds = [upper]
    while True:
        query = urllib.parse.urlencode({"select": "id,user_id,created_at", "order": "created_at.asc,id.asc",
                                        "limit": 25, "and": "(" + ",".join(bounds) + ")"})
        rows = api("GET", pending + "&" + query)
        if not rows:
            return
        yield from rows
        tail = rows[-1]
        if tail["id"] == end["id"]:
            return
        date, job_id = tail["created_at"], tail["id"]
        bounds = [upper, f"or(created_at.gt.{date},and(created_at.eq.{date},id.gt.{job_id}))"]


def claim(online: bool, keys: dict | None = None, *, has_slot: bool = True) -> dict | None:
    # A queued cancellation can finish even when every sandbox is busy or offline.
    api("PATCH", "?status=eq.queued&cancel_requested_at=not.is.null",
        {"status": "cancelled", "finished_at": now(), "log": "stopped by you before it started"})
    if not has_slot or not backend_available():
        return None
    if keys is None:
        keys = usable_keys()
    service = shared_usable()
    for job in queued_candidates():
        # The database lets only an approved TACC account queue a job (may_submit()); a row that
        # got here another way is refused, not run.
        try:
            approved = tapis_auth.may_prove(job["user_id"])
        except Exception as error:   # Supabase unreachable: leave the job queued for the next pass
            print("could not check prover access for job", job["id"], error, flush=True)
            continue
        pending = f"?id=eq.{job['id']}&status=eq.queued&cancel_requested_at=is.null"
        if not approved:
            api("PATCH", pending,
                {"status": "failed", "finished_at": now(), "log": NOT_APPROVED})
            continue
        route = route_for(job, online, keys, service and has_credit(job["user_id"]))
        if route is None:
            continue
        # Conditional update: if another worker took it first, nothing is returned.
        pool = backend_available()
        if not pool:
            return None
        taken = api("PATCH", pending, {"status": "running", "started_at": now(), "pool": pool})
        if not taken:
            continue
        taken[0]["route"] = route
        if pool == "local":
            local_jobs.add(taken[0]["id"])
        return taken[0]
    return None


class DeliveryRefused(Exception):
    """PostgREST refused the saved result. Leave it available for recovery."""


def finish(job: dict, status: str, log: str, proof: str | None = None, usage: dict | None = None,
           report: str | None = None, files: list | None = None, model_error: str | None = None) -> None:
    body = {"status": status, "finished_at": now(), "log": log[-20000:], "proof": proof,
            "report": report[:60000] if report else None, "result_files": files or None, "harness": f"{HARNESS} · {LEAN}".strip(" ·")}
    if usage is not None:
        body["usage"] = usage
        body["cost_usd"] = usage.get("cost_usd")
    if job.get("provider") == OWN and usage is not None:
        # Retry the identical result if the database was unavailable or its acknowledgement was lost.
        delivery = {"job_id": job["id"], "delivery_id": str(uuid.uuid4()), "result": body, "model_error": model_error}
        delay = 2
        while True:
            try:
                written = rest("rpc/finish_personal_job", "POST", "", delivery)
                break
            except (OSError, http.client.HTTPException, json.JSONDecodeError) as error:
                if isinstance(error, urllib.error.HTTPError) and 400 <= error.code < 500 and error.code not in (408, 409, 429):
                    raise DeliveryRefused(f"database returned HTTP {error.code}") from error
                print("job", job["id"], "retrying result and usage delivery:", error, flush=True)
                time.sleep(delay)
                delay = min(delay * 2, 60)
        if not written:
            return
    else:
        if not api("PATCH", f"?id=eq.{job['id']}&status=eq.running", body):
            return
    if job.get("request_id"):
        # The work goes to the request's branch in the project's repository, to be accepted there.
        try:
            project_git.job_done(job, status, files or [], report or (log[-1500:] if status == "failed" else None))
        except Exception as error:
            print("job", job["id"], "handing the result to the project failed:", repr(error), flush=True)


def tail(path: Path) -> str:
    return path.read_text(errors="replace")[-20000:] if path.exists() else ""


def run(job: dict) -> None:
    provider, key = job.get("route") or ("vista", None)
    # One directory per attempt, so a requeued job doesn't collide with its last run.
    base = HERE / "runs" / job["id"] / datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    base.mkdir(parents=True)
    problem, out = base / "problem", base / "run"
    try:
        # A request made in a project's workbench runs on the repository's files at the
        # commit it was made on (project_git.py); a free-standing job carries its own.
        built = harness_jobs.build(project_git.job_inputs(job) if job.get("project_id") else job, problem, EUREKA)
    except (JobError, project_git.Refused) as error:
        local_jobs.discard(job["id"])
        return finish(job, "failed", f"Error: {error}")
    if job.get("request_id"):
        rest("project_requests", "PATCH", f"?id=eq.{job['request_id']}", {"status": "running"}, prefer="return=minimal")
    env = harness_env(base)
    env.update(LOGPROBS="false", MAX_TURNS=MAX_TURNS)
    launch_secret = None
    if provider == OWN:
        # The person's gateway is checked again now: what its name resolves to can change.
        endpoint_error = safe_endpoint(key.get("base_url") or "")
        if endpoint_error or not key.get("model"):
            local_jobs.discard(job["id"])
            return finish(job, "failed", f"Error: your model setting cannot be used ({endpoint_error or 'no model is set'}); change it under Use your own key")
        launch_secret = key["api_key"]
        model = key["model"]
        env.update(BASE_URL=key["base_url"].rstrip("/"), MODEL=model)
        job["price"] = price_of(key)
    elif provider == SHARED:
        launch_secret = shared_key()
        if not launch_secret:
            local_jobs.discard(job["id"])
            return finish(job, "failed", "Error: the service's model key is not available right now; submit again later")
        model = SHARED_MODEL
        env.update(BASE_URL=SHARED_BASE_URL, MODEL=model)
        job["price"] = shared_price()
    elif vista["via"] == "litellm":
        # Through the gateway: a Tapis access token that outlives the run, handed over the same
        # way (the harness sends it as `Authorization: Bearer`, which the gateway accepts).
        launch_secret = gateway_token(JOB_TIMEOUT + 900)
        if not launch_secret:
            local_jobs.discard(job["id"])
            return finish(job, "failed", "Error: VISTA's gateway needs a Tapis token and none could be refreshed")
        model = LITELLM_MODEL
        env.update(BASE_URL=LITELLM_URL, MODEL=model)
    else:
        model = VISTA_MODEL
        env.update(BASE_URL=BASE_URL, API_KEY_FILE=API_KEY_FILE, MODEL=model)
    args = list(built["args"])
    if job.get("project_id"):
        env["BUILD_CACHE"] = str(build_cache(job["project_id"]))
    # In a pod, which has no network, the harness runs the search tools on this server.
    job["retrieval"] = bool(retrieval["on"])
    if job["retrieval"]:
        env["RETRIEVAL"] = "1"   # run.sh: the agent image, the internal retrieval network, --mcp
    if job.get("pool") == "tapis":
        # One TACC pod per agent; the token file is kept fresh by the status loop.
        env.update(IMAGE=POD_IMAGE, TAPIS_TOKEN_FILE=str(POD_TOKEN_FILE), TAPIS_SCRATCH_MIB=POD_SCRATCH_MIB,
                   TAPIS_TIME_TO_STOP=str(JOB_TIMEOUT + 1800))
        if WARM_PODS:
            env["EUREKA_WARM_PODS"] = str(WARM_DIR)
            touch_activity()
        args += ["--tapis-backend", str(EUREKA / "scripts/tapis-pod.py"), "--cpus", POD_CPUS, "--memory-mib", POD_MEMORY_MIB]
    (base / "meta.json").write_text(json.dumps({"files": built["files"], "workflow": job.get("workflow"),
                                                "provider": provider, "model": model, "pool": job.get("pool"),
                                                "paper": built["paper"], "price": job.get("price")}) + "\n")
    api("PATCH", f"?id=eq.{job['id']}", {"provider": provider, "model": model, "pool": job.get("pool"), "retrieval": job["retrieval"],
                                        "harness": f"{HARNESS} · {LEAN}".strip(" ·")})
    key_file = base / ".model-key"
    try:
        # run.sh reads the key before it backgrounds the harness.
        if launch_secret is not None:
            key_file.touch(mode=0o600)
            key_file.write_text(launch_secret)
            env["API_KEY_FILE"] = str(key_file)
        start = subprocess.run([EUREKA / "scripts/run.sh", problem, out, *args], capture_output=True, text=True, env=env)
    finally:
        if launch_secret is not None:
            key_file.unlink(missing_ok=True)
    if start.returncode:
        local_jobs.discard(job["id"])
        return finish(job, "failed", start.stdout + start.stderr, usage=usage_record(new_trace_state(), job.get("price")))
    job["provider"], job["model"] = provider, model
    paper = (job.get("spec") or {}).get("paper") or {}
    if paper.get("text"):
        # The pasted text now lives in the run's Paper.txt; keep the row light for the live pages.
        slim = {**job["spec"], "paper": {"name": paper.get("name") or "pasted text", "chars": len(paper["text"])}}
        try:
            api("PATCH", f"?id=eq.{job['id']}", {"spec": slim})
        except Exception as error:
            print("job", job["id"], "trimming the stored paper failed:", error, flush=True)
    wait(job, out)


def sources_of(base: Path) -> dict:
    """The starting proof files of a run, including a generated refutation."""
    try:
        meta = json.loads((base / "meta.json").read_text())
        if not isinstance(meta, dict):
            return {}
        if meta.get("workflow") == "disprove":
            pools = sorted((base / "run/store").glob("pool-*"))
            if not pools:
                return {}
            project = pools[0] / "source"
            if not (project / "proof-files.json").is_file():
                return {}
            paths = harness_jobs.declared(pools[0])
        else:
            project, paths = base / "problem", meta["files"]
        return {path: (project / path).read_text(errors="replace") for path in paths}
    except (JobError, OSError, ValueError, KeyError):
        return {}


def read_run_trace(out: Path, state: dict) -> dict:
    path = out / "trace.jsonl"
    # The harness creates a refutation's proof files before opening its trace.
    if not state["tracker"].sources and path.is_file():
        if sources := sources_of(out.parent):
            state["tracker"] = harness_jobs.FileTracker(sources)
    return read_trace(path, state)


def wait(job: dict, out: Path, *, resuming: bool = False) -> None:
    """Wait for the harness run in `out` to exit, then write back its result and usage."""
    pid = int((out / "pid").read_text())
    provider, model = job.get("provider") or "vista", job.get("model")
    metered = provider == OWN
    on_service = provider == SHARED
    price = job_price(job, out.parent)
    note = f" ({price['note']})" if price else ""
    started = datetime.fromisoformat(job["started_at"]).timestamp() if job.get("started_at") else time.time()
    launched = (out / "pid").stat().st_mtime
    deadline = started + JOB_TIMEOUT
    trace = new_trace_state(sources_of(out.parent))
    stop_record = out.parent / "stop.json"
    cancelled = bool(job.get("cancel_requested_at"))
    stopped = "stopped by you" if cancelled else ""
    try:
        saved_stop = json.loads(stop_record.read_text())
        if not (isinstance(saved_stop, dict) and isinstance(saved_stop.get("reason"), str)
                and isinstance(saved_stop.get("cancelled"), bool)):
            raise ValueError("invalid stop record")
        stopped, cancelled = saved_stop["reason"], saved_stop["cancelled"]
    except FileNotFoundError:
        pass
    except (OSError, ValueError) as error:
        print("job", job["id"], "could not read stop reason:", error, flush=True)
    budget_checked = 0.0
    last_progress = None

    def publish() -> None:
        nonlocal last_progress
        try:
            push_events(job, trace)
            progress = progress_record(trace, price)
            key = json.dumps({k: v for k, v in progress.items() if k != "updated_at"}, sort_keys=True)
            if key != last_progress:
                api("PATCH", f"?id=eq.{job['id']}", {"progress": progress})
                last_progress = key
        except Exception as error:
            print("job", job["id"], "live update failed:", error, flush=True)

    cancel_checked = 0.0
    other_jobs = 0.0
    try:
        while alive(pid, launched):
            read_run_trace(out, trace)
            publish()
            spent = cost_usd(trace["usage"], price)
            if on_service:
                observed = user_spent(job["user_id"], excluding_job=job["id"])
                if observed is not None:
                    other_jobs = observed
            if not stopped and time.time() - cancel_checked >= 10:
                cancel_checked = time.time()
                try:
                    row = api("GET", f"?id=eq.{job['id']}&select=cancel_requested_at")
                    if row and row[0].get("cancel_requested_at"):
                        stopped, cancelled = "stopped by you", True
                except Exception as error:
                    print("job", job["id"], "cancel check failed:", error, flush=True)
            if stopped:
                pass
            elif time.time() > deadline:
                stopped = f"stopped after {JOB_TIMEOUT // 60} minutes"
            elif on_service and round(other_jobs + spent, 6) >= SHARED_USER_LIMIT:
                stopped = (f"stopped: your account has used the ${SHARED_USER_LIMIT:.2f} of model use this service "
                           f"provides{note}; add a model key of your own to continue")
            elif on_service and spent >= SHARED_JOB_LIMIT:
                stopped = (f"stopped: the job reached this service's budget of ${SHARED_JOB_LIMIT:.2f} per job"
                           f"{note}; add a model key of your own to run longer")
            elif metered and time.time() - budget_checked >= 30:
                budget_checked = time.time()
                try:
                    row = key_row(job["user_id"])
                except Exception as error:
                    print("job", job["id"], "budget check failed:", error, flush=True)
                    row = {}
                if row is None:
                    stopped = "stopped: you removed your model key"
                elif row and float(row["spent_usd"]) + spent >= float(row["spend_limit_usd"]):
                    stopped = f"stopped: your spend limit of ${float(row['spend_limit_usd']):.2f} was reached{note}"
            if stopped:
                try:
                    write_private(stop_record, json.dumps({"reason": stopped, "cancelled": cancelled}))
                except OSError as error:
                    print("job", job["id"], "could not save stop reason:", error, flush=True)
                print("job", job["id"], stopped, flush=True)
                subprocess.run([EUREKA / "scripts/stop.sh", out], capture_output=True)
                while alive(pid, launched):
                    time.sleep(2)
                break
            time.sleep(5)
        local_jobs.discard(job["id"])
        read_run_trace(out, trace)
        publish()
        usage = usage_record(trace, price)
        full_log = (out / "run.log").read_text(errors="replace") if (out / "run.log").exists() else ""
        result = harness_jobs.collect(out, full_log)
        log = full_log[-20000:]
        if stopped:
            log = (log + "\n" + stopped).strip()
        if result["status"] == "none" and trace["submitted"] and (stopped or resuming):
            files = reverify(job, out, trace, start=bool(stopped))
            if files:
                result = {"status": "verified", "files": files, "report": result["report"]}
                log += "\nThe candidate submitted before the stop was re-verified afterwards: Lean accepts it."
        files = result["files"]
        error = None
        if metered and result["status"] == "none":
            failed = re.search(r"model request failed[^\n]*", log) or re.search(r"attempt-\d+: (.+)", log)
            if failed:
                error = (failed.group(1) if failed.lastindex else failed.group(0))[:300]
        status = result["status"]
        if status != "verified" and (status != "reported" or cancelled):
            status = "cancelled" if cancelled else "failed"
        proof = files[0]["content"] if status == "verified" else None
        finish(job, status, log, proof, usage=usage, report=result["report"], files=files, model_error=error)
    finally:
        dropped = evict_build_caches()
        if dropped:
            print("compiled-module caches dropped:", ", ".join(dropped), flush=True)


EXEC_GRACE = 120  # seconds a fresh PID may still be the launch shell before it exec's the harness


def saved_recheck(recheck: Path) -> tuple[list | None, bool]:
    """Find a fully published project or a conclusive rejection among previous checks."""
    rejected = False
    for folder in (recheck, *sorted(recheck.glob("retry-*"))):
        result = harness_jobs.collect(folder, "")
        if result["status"] == "verified":
            return result["files"], False
        for receipt in folder.glob("store/pool-*/attempts/reverification/result.json"):
            try:
                record = json.loads(receipt.read_text())
            except (OSError, ValueError):
                continue
            if isinstance(record, dict) and record.get("status") == "rejected":
                rejected = True
    return None, rejected


def legacy_verifier_running(folder: Path) -> bool:
    """Find an existing Linux reverify.sh or its controller from before verifier locks."""
    script = os.fsencode(EUREKA / "scripts/reverify.sh")
    destination = os.fsencode(folder)
    store = os.fsencode(folder / "store")
    for proc in Path("/proc").glob("[0-9]*/cmdline"):
        try:
            args = proc.read_bytes().rstrip(b"\0").split(b"\0")
        except OSError:
            continue
        if script in args and args[-1] == destination:
            return True
        if os.path.basename(args[0]) == b"harness" and (b"--store", store) in zip(args, args[1:]):
            return True
    return False


def reverify(job: dict, out: Path, trace: dict, *, start: bool = True) -> list | None:
    """Deliver a published recheck, or independently verify a stopped run's submitted files."""
    import fcntl  # The verifier runs on a Unix host.

    attempts = {attempt: out.parent / f"recheck-{attempt}" for attempt in sorted(trace["submitted"])}
    for folder in attempts.values():
        if folder.is_dir():
            files, _ = saved_recheck(folder)
            if files:
                return files
    pools = sorted((out / "store").glob("pool-*"))
    for attempt, recheck in attempts.items():
        lock = recheck.parent / (recheck.name + ".lock")
        if not start and not lock.exists() and not recheck.exists() and not legacy_verifier_running(recheck):
            continue
        with lock.open("a") as guard:
            # The script inherits this open file description, so a replacement worker waits
            # even if the parent dies while Lean is still running.
            fcntl.flock(guard, fcntl.LOCK_EX)
            # A verifier launched by an older worker did not inherit this lock.
            while legacy_verifier_running(recheck):
                time.sleep(1)
            files, rejected = saved_recheck(recheck)
            if files:
                return files
            if not start or not pools or rejected:
                continue
            agent = trace["agents"].get(attempt) or {}
            if not agent.get("artifacts"):
                continue
            artifacts = Path(agent["artifacts"])
            candidate = next((p for p in (artifacts / "candidate", artifacts / "candidate.lean") if p.exists()), None)
            if candidate is None:
                continue
            target = recheck / ("retry-" + uuid.uuid4().hex) if recheck.exists() else recheck
            print("job", job["id"], f"re-verifying the candidate {attempt} submitted before the stop", flush=True)
            try:
                subprocess.run([EUREKA / "scripts/reverify.sh", pools[0] / "source", candidate, target],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2400,
                               env=harness_env(out.parent), pass_fds=(guard.fileno(),))
            except subprocess.TimeoutExpired:
                print("job", job["id"], "re-verification timed out", flush=True)
            result = harness_jobs.collect(target, "")
            if result["status"] == "verified":
                return result["files"]
    return None


def alive(pid: int, started: float | None = None) -> bool:
    """Is the harness run still going? The PID must be a harness process, not an unrelated one
    that reused the number. Right after launch the PID can still be the backgrounded shell that
    has not exec'd the binary yet (seen under heavy load), so a young process gets a grace period."""
    try:
        cmdline = Path(f"/proc/{pid}/cmdline").read_bytes()
    except OSError:
        return False
    if os.path.basename(cmdline.split(b"\0")[0]) == b"harness":
        return True
    return started is not None and time.time() - started < EXEC_GRACE


def resume(job: dict) -> None:
    """Pick up a job left running by an earlier worker."""
    attempts = sorted((HERE / "runs" / job["id"]).glob("*/run/pid"))
    if not attempts:
        # Claimed, but the harness never started: run it again.
        api("PATCH", f"?id=eq.{job['id']}&status=eq.running", {"status": "queued", "started_at": None, "provider": None, "model": None, "pool": None})
        local_jobs.discard(job["id"])
        print("job", job["id"], "requeued (never started)", flush=True)
        return
    print("job", job["id"], "resumed", flush=True)
    if job.get("pool") == "local":
        local_jobs.add(job["id"])
    wait(job, attempts[-1].parent, resuming=True)


def guarded(action, job: dict) -> None:
    """Run one job in its own thread, recording a crash as a failed job."""
    try:
        action(job)
    except DeliveryRefused as error:
        local_jobs.discard(job["id"])
        print("job", job["id"], "result remains on disk; correct the database and restart the worker:", error, flush=True)
    except Exception as error:
        local_jobs.discard(job["id"])
        print("job", job["id"], "crashed:", repr(error), flush=True)
        try:
            finish(job, "failed", f"worker error: {error}")
        except Exception:
            pass
    print("job", job["id"], "done", flush=True)


def main() -> None:
    global HARNESS, LEAN
    if not (EUREKA / "harness/target/debug/harness").is_file():
        sys.exit(f"no built harness in {EUREKA} (scripts/build.sh)")
    if not shared_key() and not (BASE_URL and API_KEY_FILE):
        print("the service has no model of its own: every job runs on the account's own gateway, model and key", flush=True)
    service_key()
    HARNESS, LEAN = harness_info()
    decide_shim()
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    if WARM_PODS:
        touch_activity()
    print(f"worker started; harness {HARNESS} ({LEAN}) in {EUREKA}; serving with {SERVE_WITH}; "
          f"verifier: {shim['detail'] or 'host'}; up to {MAX_JOBS} jobs at once; polling", URL, flush=True)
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
        # Count restored local slots before the first poll, even if their threads start later.
        if job.get("pool") == "local":
            local_jobs.add(job["id"])
        start(resume, job)
    while True:
        for id in [id for id, thread in active.items() if not thread.is_alive()]:
            del active[id]
        job = None
        refresh_status()
        try:
            job = claim(bool(vista["online"]), has_slot=len(active) < MAX_JOBS)
        except Exception as error:  # network blips shouldn't kill the worker
            print("poll failed:", error, flush=True)
        if not job:
            time.sleep(POLL)
            continue
        print("job", job["id"], job.get("workflow"), job["theorems"], "via", job["route"][0], "on", job["pool"], flush=True)
        start(run, job)


if __name__ == "__main__":
    main()
