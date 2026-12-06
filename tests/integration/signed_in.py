"""Run the built workbench and Engine with a disposable Supabase project and a local TACC tenant.

Usage: python3 tests/integration/signed_in.py /path/to/eureka-engine
       python3 tests/integration/signed_in.py --project-files  # Git and browser only
Requires Docker, supabase 3.5.0, the built Engine worker and the portal's locked npm dependencies.
"""
from contextlib import ExitStack, contextmanager
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from urllib.parse import urlsplit
from uuid import UUID, uuid4

from tapis_provider import test_tenant

WEB = Path(__file__).resolve().parents[2]
SITE = WEB / "site"
SCHEMAS = ("schema", "schema-byok", "schema-live", "schema-workflows", "schema-models", "schema-engine",
           "schema-workbench", "schema-projects", "schema-collaboration", "schema-repos", "schema-tapis",
           "schema-job-usage", "schema-project-file-edits", "schema-project-creation", "schema-project-queue-results", "schema-lockdown",
           "schema-project-membership")


def ports(count):
    with ExitStack() as stack:
        sockets = [stack.enter_context(socket.socket()) for _ in range(count)]
        for sock in sockets:
            sock.bind(("127.0.0.1", 0))
        return [sock.getsockname()[1] for sock in sockets]


@contextmanager
def local_supabase(root, portal_origin, *, realtime=False, storage=False, seed=None):
    project = "eureka-test-" + uuid4().hex[:12]
    api, db, shadow = ports(3)
    folder = root / "supabase"
    migrations = folder / "migrations"
    migrations.mkdir(parents=True)
    for i, name in enumerate(SCHEMAS, 1):
        shutil.copyfile(WEB / (name + ".sql"), migrations / f"20200101{i:06d}_{name}.sql")
    if seed is not None:
        shutil.copyfile(seed, folder / "seed.sql")
    (folder / "config.jsonc").write_text(json.dumps({
        "project_id": project, "api": {"port": api},
        "db": {"port": db, "shadow_port": shadow, "major_version": 17, "seed": {"enabled": seed is not None}},
        "auth": {"site_url": portal_origin, "enable_signup": False, "hook": {"custom_access_token": {
            "enabled": True, "uri": "pg-functions://postgres/public/tacc_access_token_hook"}}},
    }))
    cli = ["supabase", "--workdir", str(root)]
    if subprocess.check_output(["supabase", "--version"], text=True).strip() != "3.5.0":
        raise RuntimeError("Use Supabase CLI 3.5.0 for this test.")
    subprocess.run(["docker", "network", "create", "--opt", "com.docker.network.bridge.host_binding_ipv4=127.0.0.1",
                    project], check=True, stdout=subprocess.DEVNULL)
    try:
        # The CLI's successful startup report includes credentials. Read only the local status JSON.
        excluded = "imgproxy,mailpit,postgres-meta,studio,edge-runtime,logflare,vector,supavisor"
        if not storage:
            excluded += ",storage-api"
        subprocess.run([*cli, "start", "--network-id", project, "-x", excluded if realtime else "realtime," + excluded],
                       check=True, stdout=subprocess.DEVNULL)
        settings = json.loads(subprocess.check_output([*cli, "status", "-o", "json"], text=True))
        if settings["API_URL"] != f"http://127.0.0.1:{api}":
            raise RuntimeError("Unexpected API address for the local Supabase project.")
        yield settings
    finally:
        try:
            subprocess.run([*cli, "stop", "--project-id", project, "--no-backup"], check=True, stdout=subprocess.DEVNULL)
        finally:
            subprocess.run(["docker", "network", "rm", project], check=True, stdout=subprocess.DEVNULL)


@contextmanager
def local_service(root, script, port, env):
    with (root / (script + ".log")).open("w") as log:
        process = subprocess.Popen([sys.executable, str(WEB / script)], env=env, stdout=log, stderr=log)
    try:
        deadline = time.monotonic() + 15
        while process.poll() is None and time.monotonic() < deadline:
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=1):
                    break
            except OSError:
                time.sleep(0.05)
        else:
            raise RuntimeError(f"The local {script} service did not start.")
        yield
    finally:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def service_request(settings, path, *, body=None, method=None):
    api = settings["API_URL"]
    data = json.dumps(body).encode() if body is not None else None
    headers = {"apikey": settings["SECRET_KEY"], "Content-Type": "application/json", "Prefer": "return=representation"}
    with urllib.request.urlopen(urllib.request.Request(api + path, data=data, headers=headers, method=method), timeout=20) as reply:
        return json.load(reply)


def seed_run_history(settings):
    account = service_request(settings, "/auth/v1/admin/users", body={"email": "proof-reader@example.test", "email_confirm": True})
    rows = [{"id": str(UUID(int=n)), "user_id": account["id"], "tool": "check", "source": "web", "status": "ok",
             "created_at": "2026-01-01T00:00:00Z" if n == 1 else "2026-01-02T00:00:00Z",
             "request": {"content": "#check (12, 34)" if n == 2 else f"#check {n}"}, "response": {"okay": True}}
            for n in range(1, 1003)]
    service_request(settings, "/rest/v1/engine_runs", body=rows)


@contextmanager
def authenticated_portal(root, settings, portal_port, auth_port):
    portal = f"http://127.0.0.1:{portal_port}"
    api = settings["API_URL"]
    if urlsplit(api).hostname != "127.0.0.1":
        raise ValueError("Use a disposable loopback Supabase project.")
    service_key = root / "service-key"
    service_key.write_text(settings["SECRET_KEY"])
    env = {key: os.environ[key] for key in ("PATH", "HOME", "TMPDIR", "CHROME_BIN") if key in os.environ}
    build = root / "site"
    subprocess.run(["npm", "run", "build", "--", "--outDir", str(build)], cwd=SITE, check=True,
                   env={**env, "VITE_SUPABASE_URL": api, "VITE_SUPABASE_PUBLISHABLE_KEY": settings["PUBLISHABLE_KEY"]})
    with test_tenant(portal + "/auth/tapis/callback") as (tenant, client):
        client_path = root / "client"
        client_path.write_text(json.dumps(client))
        auth_env = {**env, "PUBLIC_URL": portal, "TAPIS_BASE": tenant, "AUTH_PORT": str(auth_port),
                    "TAPIS_CLIENT_FILE": str(client_path), "SUPABASE_URL": api, "SUPABASE_SERVICE_KEY_FILE": str(service_key)}
        with local_service(root, "tapis_auth.py", auth_port, auth_env):
            yield {**env, "EUREKA_TEST_DIST": str(build), "EUREKA_PORTAL_PORT": str(portal_port),
                   "EUREKA_TEST_SUPABASE": api, "EUREKA_TEST_TENANT": tenant,
                   "EUREKA_TEST_SIGNIN": f"http://127.0.0.1:{auth_port}"}


@contextmanager
def project_service(root, settings, browser_env, port, *, backup_bucket=""):
    repo_env = {**browser_env, "SUPABASE_URL": settings["API_URL"], "SUPABASE_SERVICE_KEY_FILE": str(root / "service-key"),
                "REPOS": str(root / "repos"), "REPO_PORT": str(port), "BACKUP_BUCKET": backup_bucket, "BACKUP_EVERY": "1",
                "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
    with local_service(root, "project_git.py", port, repo_env):
        yield {**browser_env, "EUREKA_TEST_REPO": f"http://127.0.0.1:{port}"}, repo_env


def check_project_backup(root, review, repo_env):
    pid = review["project"]
    original = root / "repos" / f"{pid}.git"
    bundle = root / "downloaded.bundle"
    command = [sys.executable, str(WEB / "project_git.py"), "fetch-backup", pid, str(bundle)]
    expected = subprocess.check_output(["git", "--git-dir", original, "for-each-ref",
                                        "--format=%(objectname) %(refname)"]).splitlines()
    assert any(b" refs/heads/eureka/" in ref for ref in expected), "The worker must have published a proof branch"
    deadline = time.monotonic() + 40
    while time.monotonic() < deadline:
        fetch = subprocess.run(command, env=repo_env, capture_output=True, timeout=10)
        if fetch.returncode == 0:
            uploaded = subprocess.check_output(["git", "bundle", "list-heads", bundle]).splitlines()
            if sorted(ref for ref in uploaded if not ref.endswith(b" HEAD")) == sorted(expected):
                break
        time.sleep(0.4)
    else:
        raise RuntimeError("The scheduled project backup did not deliver all refs to the local Storage bucket")
    recovered = root / "recovered.git"
    subprocess.run(["git", "clone", "--quiet", "--mirror", bundle, recovered], check=True)
    source = subprocess.check_output(["git", "--git-dir", recovered, "show",
                                      review["result_commit"] + ":" + review["path"]]).decode()
    assert source == review["after"], "The restored worker commit must contain the reviewed proof"
    print("Recovered main, the proof branch and the reviewed Lean source from private Supabase Storage", flush=True)


def signed_in(root, settings, portal_port, auth_port, repo_port, core_gateway=None, environment=None, tool_contract=None):
    with authenticated_portal(root, settings, portal_port, auth_port) as browser_env:
        bucket = "test-project-backups"
        service_request(settings, "/storage/v1/bucket", body={"id": bucket, "name": bucket, "public": False})
        with project_service(root, settings, browser_env, repo_port, backup_bucket=bucket) as (env, repo_env), ExitStack() as services:
            api = settings["API_URL"]
            mode = "--project-files"
            if core_gateway:
                gateway = services.enter_context(core_gateway(supabase_url=api, publishable_key=settings["PUBLISHABLE_KEY"],
                                                              service_key_file=root / "service-key"))
                env.update(EUREKA_ENGINE_URL=gateway, EUREKA_ENGINE_ENVIRONMENT=environment, EUREKA_TEST_TOOL_RESULTS=str(tool_contract))
                mode = "--signed-in"
            else:
                seed_run_history(settings)
            subprocess.run(["node", "test/portal-browser.mjs", mode], cwd=SITE, check=True, env=env)
            fixture = [sys.executable, str(WEB / "tests/integration/project_review.py")]
            review = subprocess.check_output(fixture, env=repo_env, text=True)
            ids = json.loads(review)
            with subprocess.Popen([*fixture, "--finish-stopped-reply", ids["project"], ids["request"]], env=repo_env) as worker:
                try:
                    subprocess.run(["node", "test/portal-browser.mjs", "--project-review"], cwd=SITE, check=True,
                                   env={**env, "EUREKA_TEST_REVIEW": review}, timeout=150)
                    if worker.wait(timeout=10) != 0:
                        raise RuntimeError("The queue worker did not finish the signed-in project reply")
                finally:
                    if worker.poll() is None:
                        worker.terminate()
            check_project_backup(root, ids, repo_env)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    core_gateway, environment, tool_contract = None, None, None
    if sys.argv[1] != "--project-files":
        sys.path.insert(0, str(Path(sys.argv[1]).resolve()))
        from tests.integration.core_gateway import core_gateway, ENVIRONMENT
        environment = ENVIRONMENT
        tool_contract = Path(sys.argv[1]).resolve() / "tests/contracts/tool-results.json"
    portal_port, auth_port, repo_port = ports(3)
    with tempfile.TemporaryDirectory(prefix="eureka-proof-") as temp:
        root = Path(temp)
        with local_supabase(root, f"http://127.0.0.1:{portal_port}", realtime=core_gateway is not None, storage=True,
                            seed=Path(__file__).with_name("membership_rollback.sql")) as settings:
            signed_in(root, settings, portal_port, auth_port, repo_port, core_gateway, environment, tool_contract)
