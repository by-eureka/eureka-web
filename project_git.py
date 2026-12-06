#!/usr/bin/env python3
"""Projects as git repositories: the service behind the workbench's project mode.

    ./start.sh            (or: python3 project_git.py, with the settings below)

Every project (a row of `engine_projects`) has a bare repository in REPOS/<project id>.git.
Its Lean files and informal sources live there; a save in the workbench, an accepted
suggestion and a restore are commits on `main`, and each thing asked of Eureka is worked on a
branch `eureka/<thread>` whose runs build on one another. Supabase keeps what is not in git
(schema-repos.sql): roles, requests, links between a source and a declaration, the GitHub tie.

Caddy sends /repo/* here (Caddyfile.local). The browser authenticates with its Supabase
session (`Authorization: Bearer <access token>`); the role in the project decides what it
may do: owner and editor write, viewer and (for public projects) anyone read.

  GET  /repo/<id>/tree?ref=            files of a commit (default main): path and size
  GET  /repo/<id>/files?ref=           the same with the text of every text file
  GET  /repo/<id>/file?path=&ref=      one file's text
  GET  /repo/<id>/log?path=&limit=     history, newest first
  GET  /repo/<id>/diff?from=&to=       files that differ, with both texts
  POST /repo/<id>/init                 create the repository (from the project's saved files)
  POST /repo/<id>/commit               {message, base, changes: [{path, content} | {path, delete} |
                                        {path, rename}]}: one commit on main
  POST /repo/<id>/restore              {commit, base?}: restore that tree if the reviewed tip still matches
  POST /repo/<id>/sources              {arxiv} or {name, text}: add an informal source
  POST /repo/<id>/requests             {workflow, scope, prompt, theorems, parent_id}: ask Eureka
  GET  /repo/<id>/requests/<rid>       its suggestion: [{path, before, after}] against main now
  POST /repo/<id>/requests/<rid>/accept   {files: {path: content}}: commit what was accepted
  POST /repo/<id>/requests/<rid>/reject | /cancel

worker.py imports this module for the other half: the files a request's job runs on, and
committing what the job produced to the request's branch.

Backups: every repository that changed is copied, within a few minutes, as a `git bundle` (all
branches, the whole history) to the private Supabase Storage bucket BACKUP_BUCKET, one object
per project, overwritten each time. `python3 project_git.py backup` copies all of them now;
`python3 project_git.py fetch-backup <project id> <file>` downloads one (restore it with
`git clone --bare <file> repos/<project id>.git`).

Uses only the standard library and the `git` command.

Settings (environment):
  REPOS            where the repositories live (default ./repos)
  REPO_PORT        default 8440 (listens on 127.0.0.1 only)
  BACKUP_BUCKET    default project-backups (a private Storage bucket; empty turns backups off)
  BACKUP_EVERY     seconds between rounds of copying changed repositories (default 120)
  SUPABASE_URL, SUPABASE_SERVICE_KEY_FILE   as worker.py
"""

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import harness_jobs
import tapis_auth

HERE = Path(__file__).resolve().parent
REPOS = Path(os.environ.get("REPOS", HERE / "repos"))
PORT = int(os.environ.get("REPO_PORT", "8440"))
SUPABASE = os.environ.get("SUPABASE_URL", "https://oqbbhjzhxcjpbaajvvzn.supabase.co").rstrip("/")
SERVICE_KEY_FILE = Path(os.environ.get("SUPABASE_SERVICE_KEY_FILE", HERE / ".secrets/supabase-service.key"))
BACKUP_BUCKET = os.environ.get("BACKUP_BUCKET", "project-backups")
BACKUP_EVERY = int(os.environ.get("BACKUP_EVERY", "120"))
MAIN = "main"
ID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
SHA = re.compile(r"^[0-9a-f]{7,40}$")
REF = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$")
# A file of a project: no hidden or parent components, nothing git or a shell would trip on.
FILE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_ .+-]*(/[A-Za-z0-9_][A-Za-z0-9_ .+-]*)*$")
MAX_FILE = 500_000         # bytes of one text file served or written
MAX_TREE = 8_000_000       # bytes of text served for a whole tree
MAX_PATHS = 2000
SOURCES = "sources/"       # informal sources (papers, notes) live here
TEXT = (".lean", ".md", ".tex", ".txt", ".toml", ".json", ".bib", ".yml", ".yaml", ".cfg", ".gitignore", "lean-toolchain")
WORKFLOWS = harness_jobs.WORKFLOWS
ROBOT = ("Eureka", "eureka@by-eureka.org")


class Refused(Exception):
    """Something to tell the caller, with an HTTP status."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


# -- git plumbing ----------------------------------------------------------------------------

locks: dict[str, threading.Lock] = {}
locks_guard = threading.Lock()


def lock(pid: str) -> threading.Lock:
    with locks_guard:
        return locks.setdefault(pid, threading.Lock())


def repo(pid: str) -> Path:
    if not ID.match(pid):
        raise Refused("no such project", 404)
    return REPOS / f"{pid}.git"


def git(path: Path, *args: str, data: bytes | None = None, env: dict | None = None, check: bool = True) -> bytes:
    result = subprocess.run(["git", "--git-dir", str(path), *args], input=data, capture_output=True, timeout=120,
                            env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(Path.home()),
                                 "GIT_CONFIG_NOSYSTEM": "1", "GIT_TERMINAL_PROMPT": "0", **(env or {})})
    if check and result.returncode:
        raise RuntimeError(f"git {args[0]}: {result.stderr.decode(errors='replace').strip()[-400:]}")
    return result.stdout


def exists(pid: str) -> bool:
    return (repo(pid) / "HEAD").is_file()


def create(pid: str) -> None:
    path = repo(pid)
    if (path / "HEAD").is_file():
        return
    REPOS.mkdir(mode=0o700, parents=True, exist_ok=True)
    subprocess.run(["git", "init", "--bare", "--quiet", "--initial-branch", MAIN, str(path)], check=True, capture_output=True)


def rev(pid: str, ref: str = MAIN) -> str | None:
    """The commit a branch or commit id names, or None."""
    if not (REF.match(ref) or SHA.match(ref)) or ".." in ref:
        raise Refused("not a branch or commit")
    name = ref if SHA.match(ref) else f"refs/heads/{ref}"
    out = git(repo(pid), "rev-parse", "--verify", "--quiet", name + "^{commit}", check=False).strip()
    return out.decode() or None


def check_path(path) -> str:
    if (not isinstance(path, str) or len(path) > 300 or not FILE.match(path) or path.endswith("/")
            or any(part in ("", ".", "..") or part.lower() == ".git" for part in path.split("/"))):
        raise Refused(f"not a usable file path: {path!r}")
    return path


def is_text(path: str) -> bool:
    return path.lower().endswith(TEXT) or "." not in path.rsplit("/", 1)[-1]


def tree(pid: str, ref: str = MAIN) -> tuple[str | None, list[dict]]:
    """(commit, [{path, size, blob}]) of a ref; (None, []) for a repository without commits."""
    commit = rev(pid, ref)
    if not commit:
        return None, []
    out = git(repo(pid), "ls-tree", "-r", "-l", "-z", commit).decode(errors="replace")
    files = []
    for entry in out.split("\0"):
        if not entry:
            continue
        meta, path = entry.split("\t", 1)
        mode, kind, blob, size = meta.split()
        if kind == "blob":
            files.append({"path": path, "size": int(size) if size.isdigit() else 0, "blob": blob})
    return commit, files[:MAX_PATHS]


def read(pid: str, path: str, ref: str = MAIN) -> str | None:
    commit = rev(pid, ref)
    if not commit:
        return None
    result = subprocess.run(["git", "--git-dir", str(repo(pid)), "cat-file", "blob", f"{commit}:{check_path(path)}"],
                            capture_output=True, timeout=60)
    return None if result.returncode else result.stdout.decode("utf-8", "replace")


def files(pid: str, ref: str = MAIN, only=None) -> tuple[str | None, list[dict]]:
    """(commit, [{path, content}]) for the text files of a ref, within the size limits."""
    commit, entries = tree(pid, ref)
    wanted = [e for e in entries if is_text(e["path"]) and e["size"] <= MAX_FILE and (only is None or only(e["path"]))]
    if not wanted:
        return commit, []
    batch = git(repo(pid), "cat-file", "--batch", data="".join(e["blob"] + "\n" for e in wanted).encode())
    out, at, total = [], 0, 0
    for entry in wanted:
        end = batch.index(b"\n", at)
        size = int(batch[at:end].split()[2])
        body = batch[end + 1:end + 1 + size]
        at = end + 1 + size + 1
        total += size
        if total > MAX_TREE:
            break
        out.append({"path": entry["path"], "content": body.decode("utf-8", "replace")})
    return commit, out


def require_new_path(repo_path: Path, name: str, index_env: dict) -> None:
    parts = name.split("/")
    prefixes = ["/".join(parts[:i]) for i in range(1, len(parts))]
    tracked = git(repo_path, "ls-files", "-z", "--", name, *prefixes, env=index_env)
    for entry in tracked.decode(errors="replace").split("\0"):
        if entry == name or entry.startswith(name + "/"):
            raise Refused(f"{name} already exists", 409)
        if entry in prefixes:
            raise Refused(f"{entry} is a file and cannot contain {name}", 409)


def commit(pid: str, changes: list[dict], message: str, author: tuple[str, str], branch: str = MAIN,
           parent: str | None = None, extra_parent: str | None = None, *, tree_from: str | None = None,
           expected_head: str | None = None) -> tuple[str | None, bool]:
    """One commit on `branch` (created from `parent` when it does not exist yet).
    changes: {path, content} writes, {path, delete: true} removes, {path, rename: new} moves.
    Set create on a write to require a free destination. expected_head pins the branch tip,
    with an empty string denoting a new branch.
    tree_from selects a saved tree for restoration while the current branch tip remains the parent.
    Returns (the branch's commit, whether anything changed)."""
    path = repo(pid)
    tip = rev(pid, branch)
    if expected_head is not None and expected_head != (tip or ""):
        raise Refused("the project changed while saving; try the save again", 409)
    base = tip or parent
    with tempfile.TemporaryDirectory() as scratch:
        env = {"GIT_INDEX_FILE": str(Path(scratch) / "index")}
        source = tree_from or base
        if source:
            git(path, "read-tree", source, env=env)
        for change in changes:
            name = check_path(change.get("path"))
            if change.get("rename"):
                target = check_path(change["rename"])
                listed = git(path, "ls-files", "-s", "-z", "--", name, env=env)
                meta, _, filename = listed.partition(b"\t")
                if filename != name.encode() + b"\0":
                    raise Refused(f"{name} does not exist")
                if name == target:
                    continue
                mode, blob, _ = meta.decode().split()
                git(path, "update-index", "--index-info", data=f"0 {'0' * 40}\t{name}\n".encode(), env=env)
                require_new_path(path, target, env)
                git(path, "update-index", "--add", "--cacheinfo", f"{mode},{blob},{target}", env=env)
            elif change.get("delete"):
                git(path, "update-index", "--index-info", data=f"0 {'0' * 40}\t{name}\n".encode(), env=env)
            else:
                if change.get("create"):
                    require_new_path(path, name, env)
                content = change.get("content")
                if not isinstance(content, str) or len(content.encode()) > MAX_FILE:
                    raise Refused(f"{name} is missing its text or is over {MAX_FILE:,} bytes")
                blob = git(path, "hash-object", "-w", "--stdin", data=content.encode()).decode().strip()
                git(path, "update-index", "--add", "--cacheinfo", f"100644,{blob},{name}", env=env)
        new_tree = git(path, "write-tree", env=env).decode().strip()
    unchanged = bool(base and git(path, "rev-parse", base + "^{tree}").decode().strip() == new_tree and not extra_parent)
    if unchanged:
        if tip:
            return tip, False
        sha = base  # A new thread may point directly to its starting commit.
    else:
        stamp = {"GIT_AUTHOR_NAME": author[0] or "Someone", "GIT_AUTHOR_EMAIL": author[1] or "unknown@by-eureka.org",
                 "GIT_COMMITTER_NAME": ROBOT[0], "GIT_COMMITTER_EMAIL": ROBOT[1]}
        parents = [x for p in (base, extra_parent) if p for x in ("-p", p)]
        sha = git(path, "commit-tree", new_tree, *parents, "-m", message.strip()[:5000] or "Update", env=stamp).decode().strip()
    try:
        git(path, "update-ref", f"refs/heads/{branch}", sha, tip or "")
    except RuntimeError:
        if rev(pid, branch) != tip:
            raise Refused("the project changed while saving; try the save again", 409)
        raise
    return sha, not unchanged


def log(pid: str, ref: str = MAIN, path: str | None = None, limit: int = 100) -> list[dict]:
    start = rev(pid, ref)
    if not start:
        return []
    fmt = "%x1e%H%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%b%x1f"
    # Main's own line of history: an accepted suggestion is one entry (what it changed on main).
    args = ["log", f"-{max(1, min(limit, 500))}", "--first-parent", "-m", f"--format={fmt}", "--name-status", start]
    if path:
        args += ["--", check_path(path)]
    out = git(repo(pid), *args).decode(errors="replace")
    commits = []
    for record in out.split("\x1e"):
        parts = record.split("\x1f")
        if len(parts) < 7:
            continue
        commits.append({"commit": parts[0].strip(), "author": parts[1], "email": parts[2], "date": parts[3],
                        "subject": parts[4], "body": parts[5].strip(), "files": _names(parts[6])})
    return commits


def _names(text: str) -> list[dict]:
    out = []
    for line in text.strip().splitlines():
        bits = line.split("\t")
        if len(bits) >= 2 and bits[0][:1] in "AMDRC":
            out.append({"status": bits[0][:1], "path": bits[-1]})
    return out


def diff(pid: str, old: str | None, new: str | None) -> list[dict]:
    """Files that differ between two commits, with both texts ({path, before, after}; None =
    absent). Either side may be None (an empty tree)."""
    if old and new:
        names = git(repo(pid), "diff", "--no-renames", "--name-only", "-z", old, new)
    elif old or new:
        names = git(repo(pid), "ls-tree", "-r", "--name-only", "-z", old or new)
    else:
        return []
    out = []
    for path in sorted(names.decode(errors="replace").split("\0")[:-1]):
        if not is_text(path):
            out.append({"path": path, "before": None, "after": None, "binary": True})
            continue
        out.append({"path": path, "before": read(pid, path, old) if old else None,
                    "after": read(pid, path, new) if new else None})
    return out


def lean_files(pid: str, ref: str) -> list[dict]:
    """The Lean modules of a commit the harness can take: paths that are module names."""
    return files(pid, ref, only=lambda p: harness_jobs.PATH.match(p) is not None
                 and p.split("/")[0].removesuffix(".lean") != "Proofs")[1]


# -- Supabase --------------------------------------------------------------------------------

def service_headers() -> dict:
    key = SERVICE_KEY_FILE.read_text().strip()
    headers = {"apikey": key, "Content-Type": "application/json"}
    if key.startswith("eyJ"):
        headers["Authorization"] = f"Bearer {key}"
    return headers


def rest(path: str, method: str = "GET", body=None, prefer: str = "return=representation"):
    request = urllib.request.Request(f"{SUPABASE}/rest/v1/{path}", method=method,
                                     data=json.dumps(body).encode() if body is not None else None,
                                     headers={**service_headers(), "Prefer": prefer})
    with urllib.request.urlopen(request, timeout=30) as response:
        raw = response.read()
        return json.loads(raw) if raw else []


sessions: dict[str, tuple[float, dict]] = {}


def user_of(token: str | None) -> dict | None:
    """The Eureka account a browser's access token belongs to ({id, email}), or None. Only an
    account linked to a TACC identity counts: any other token is nobody's (schema-lockdown.sql)."""
    if not token:
        return None
    cached = sessions.get(token)
    if cached and cached[0] > time.time():
        return cached[1]
    request = urllib.request.Request(f"{SUPABASE}/auth/v1/user",
                                     headers={"apikey": SERVICE_KEY_FILE.read_text().strip(), "Authorization": f"Bearer {token}"})
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            data = json.loads(response.read())
    except urllib.error.HTTPError:
        return None
    user = {"id": data.get("id"), "email": (data.get("email") or "").lower()}
    if not user["id"] or not tapis_auth.linked(user["id"]):
        return None
    if len(sessions) > 2000:
        sessions.clear()
    sessions[token] = (time.time() + 60, user)
    return user


def project(pid: str) -> dict:
    if not ID.match(pid):
        raise Refused("no such project", 404)
    rows = rest(f"engine_projects?id=eq.{pid}&select=id,user_id,name,is_public,repo_ready,head,github,backup,environment,auto_accept")
    if not rows:
        raise Refused("no such project", 404)
    return rows[0]


def role_in(proj: dict, user: dict | None) -> str | None:
    """owner | editor | viewer for a member, 'public' for anyone on a public project, else None."""
    if user:
        if proj["user_id"] == user["id"]:
            return "owner"
        email = urllib.parse.quote(user["email"])
        members = rest(f"engine_project_members?project_id=eq.{proj['id']}&or=(user_id.eq.{user['id']},email.eq.{email})&select=role")
        if members:
            return members[0]["role"]
    return "public" if proj["is_public"] else None


def event(pid: str, user: dict, kind: str, payload: dict) -> None:
    try:
        rest("engine_project_events", "POST", {"project_id": pid, "user_id": user["id"], "actor_email": user["email"],
                                               "type": kind, "payload": payload}, prefer="return=minimal")
    except Exception as error:
        print("event not recorded:", kind, error, flush=True)


def record_head(pid: str, head: str | None, *, pending_only: bool = False) -> bool:
    """On an initialization retry, update only a project still waiting for its first head."""
    path = f"engine_projects?id=eq.{pid}" + ("&repo_ready=eq.false" if pending_only else "")
    rows = rest(path, "PATCH", {"head": head, "repo_ready": True,
                                "updated_at": datetime.now(timezone.utc).isoformat()},
                prefer="return=representation" if pending_only else "return=minimal")
    return not pending_only or bool(rows)


def moved(pid: str, head: str | None) -> None:
    record_head(pid, head)
    notify_main(pid, head)


def notify_main(pid: str, head: str | None) -> None:
    for hook in after_main:
        try:
            hook(pid, head)
        except Exception as error:
            print("after-commit hook failed:", type(error).__name__, error, flush=True)


after_main: list = []   # callables (project id, commit): project_github.py registers pushes here


# -- Operations ------------------------------------------------------------------------------

def author_of(user: dict) -> tuple[str, str]:
    return (user["email"].split("@")[0] or "someone", user["email"] or "unknown@by-eureka.org")


def init(pid: str, user: dict) -> str | None:
    """Create the repository; a project that had saved files (the earlier model) starts with them."""
    with lock(pid):
        create(pid)
        head = rev(pid)
        existing = bool(head)
        if not existing:
            rows = rest(f"engine_project_files?project_id=eq.{pid}&select=position,engine_files(name,content)&order=position")
            changes, taken = [], set()
            for row in rows:
                file = row.get("engine_files") or {}
                path = harness_jobs_path(file.get("name") or "File")
                while path.lower() in taken:
                    path = path.removesuffix(".lean") + "_.lean"
                taken.add(path.lower())
                changes.append({"path": path, "content": file.get("content") or ""})
            if not changes:
                changes = [{"path": "Main.lean", "content": "import Mathlib\n"}]
            head, _ = commit(pid, changes, "Start the project", author_of(user))
        updated = record_head(pid, head, pending_only=existing)
    if updated:
        notify_main(pid, head)
    return head


def harness_jobs_path(name: str) -> str:
    """A module path from a saved file's name ("my lemmas.lean" -> "My_lemmas.lean")."""
    parts = [re.sub(r"[^A-Za-z0-9_]", "_", p) for p in re.sub(r"\.lean$", "", name, flags=re.I).split("/")]
    parts = [p for p in parts if p] or ["File"]
    if not parts[0][0].isalpha():
        parts[0] = "F" + parts[0]
    parts[0] = parts[0][0].upper() + parts[0][1:]
    return "/".join(parts) + ".lean"


def require_unchanged(pid: str, base: str | None, head: str | None, paths) -> None:
    if base is None or base == head:
        return
    if not isinstance(base, str) or not SHA.fullmatch(base) or not head or not rev(pid, base):
        raise Refused("the saved revision is no longer available", 409)
    modified = git(repo(pid), "diff", "--no-renames", "--name-only", "-z", base, head, "--", *sorted(paths))
    clash = sorted(path.decode(errors="replace") for path in modified.split(b"\0") if path)
    if clash:
        raise Refused("changed by someone else since you opened it: " + ", ".join(clash), 409)


def save(pid: str, user: dict, body: dict) -> dict:
    changes = body.get("changes")
    if not isinstance(changes, list) or not changes or len(changes) > 200:
        raise Refused("nothing to commit")
    if not all(isinstance(change, dict) for change in changes):
        raise Refused("each change must specify a file path")
    with lock(pid):
        head = rev(pid)
        base = body.get("base")
        paths = [check_path(c.get("path")) for c in changes]
        affected = set(paths) | {check_path(c["rename"]) for c in changes if c.get("rename")}
        require_unchanged(pid, base, head, affected)
        message = (body.get("message") or "").strip() or ("Edit " + ", ".join(paths[:3]) + (f" and {len(paths) - 3} more" if len(paths) > 3 else ""))
        sha, changed = commit(pid, changes, message, author_of(user), expected_head=head or "")
    if changed:
        moved(pid, sha)
        event(pid, user, "commit", {"commit": sha, "message": message, "files": paths[:20]})
    return {"head": sha, "changed": changed}


def restore(pid: str, user: dict, body: dict) -> dict:
    target = rev(pid, str(body.get("commit") or ""))
    if not target:
        raise Refused("no such version", 404)
    with lock(pid):
        sha, changed = commit(pid, [], f"Restore the version of {target[:10]}", author_of(user),
                              tree_from=target, expected_head=body.get("base"))
    if changed:
        moved(pid, sha)
        event(pid, user, "restored", {"commit": sha, "to": target})
    return {"head": sha, "changed": changed}


def add_source(pid: str, user: dict, body: dict) -> dict:
    if body.get("arxiv"):
        ident = harness_jobs.normalize_arxiv(body["arxiv"])
        text, title = harness_jobs.fetch_arxiv(ident)
        name = "arXiv-" + ident.replace("/", "_") + ".tex"
        message = f"Add the source of arXiv:{ident}" + (f" ({title})" if title else "")
    else:
        text = body.get("text")
        name = re.sub(r"[^A-Za-z0-9_.+-]", "_", (body.get("name") or "notes.md").rsplit("/", 1)[-1])[:120] or "notes.md"
        if not is_text(name):
            name += ".txt"
        message = f"Add the source {name}"
    if not isinstance(text, str) or not text.strip():
        raise Refused("the source is empty")
    if len(text.encode()) > MAX_FILE:
        text = text.encode()[:MAX_FILE - 200].decode("utf-8", "ignore") + "\n\n[cut: the source is longer than a project file may be]\n"
    with lock(pid):
        sha, changed = commit(pid, [{"path": SOURCES + name, "content": text}], message, author_of(user))
    if changed:
        moved(pid, sha)
        event(pid, user, "commit", {"commit": sha, "message": message, "files": [SOURCES + name]})
    return {"head": sha, "path": SOURCES + name}


# -- Requests: asking Eureka ------------------------------------------------------------------

def thread_branch(request: dict) -> str:
    return "eureka/" + (request.get("parent_id") or request["id"])[:13]


def check_passage(pid: str, revision: str, source: dict) -> None:
    """Compare a workbench selection with the immutable Git revision the worker will use."""
    start, end = source.get("start"), source.get("end")
    path, quote = source.get("path"), source.get("quote")
    if (type(start) is not int or type(end) is not int or not 0 <= start < end
            or not isinstance(path, str) or not path.startswith(SOURCES) or not isinstance(quote, str) or not quote):
        raise Refused("Select a passage from a project source.")
    contents = read(pid, path, revision)
    # DOM offsets count UTF-16 code units, including both units of a supplementary character.
    encoded = contents.encode("utf-16-le") if contents is not None else b""
    if end <= len(encoded) // 2:
        try:
            passage = encoded[start * 2:end * 2].decode("utf-16-le")
        except UnicodeDecodeError:
            pass
        else:
            if passage == quote or passage.strip() == quote:
                return
    raise Refused("The selected passage changed. Reload the sources and select it again.", 409)


def ask(pid: str, proj: dict, user: dict, body: dict) -> dict:
    """Queue a workflow on the project as it stands on main (or, for a follow-up, on the
    thread's branch): a row of project_requests and the job the worker runs."""
    # This service inserts the job with the service key, which no row-level policy stops, so it
    # makes the check the `submit own jobs` policy makes for the browser (may_submit()).
    if not tapis_auth.may_prove(user["id"]):
        raise Refused("your TACC account is not approved for the prover yet: ask for access on the Prove page", 403)
    workflow = body.get("workflow")
    if workflow not in WORKFLOWS:
        raise Refused("unknown workflow")
    prompt = str(body.get("prompt") or "")[:harness_jobs.MAX_PROMPT]
    theorems = [n for n in (body.get("theorems") or []) if isinstance(n, str) and harness_jobs.NAME.match(n)][:200]
    scope = body.get("scope") if isinstance(body.get("scope"), dict) else {}
    parent = None
    if body.get("parent_id"):
        if not ID.match(str(body["parent_id"])):
            raise Refused("no such thread", 404)
        rows = rest(f"project_requests?id=eq.{body['parent_id']}&project_id=eq.{pid}&select=id,parent_id,branch,base_commit")
        if not rows:
            raise Refused("no such thread", 404)
        parent = rows[0]
    head = rev(pid)
    if not head:
        raise Refused("the project has no files yet")
    root = (parent.get("parent_id") or parent["id"]) if parent else None
    branch = parent["branch"] if parent and parent.get("branch") else None
    start = (rev(pid, branch) if branch else None) or head
    source = scope.get("source") if isinstance(scope.get("source"), dict) else None
    if source and ("start" in source or "end" in source):
        check_passage(pid, start, source)
    modules = lean_files(pid, start)
    problem = preflight(pid, start, modules, scope.get("path"))
    if problem:
        raise Refused(problem)
    if not modules and workflow not in harness_jobs.DRAFT:
        raise Refused("the project has no Lean file the prover can take (paths must be module names, like Demo/Basic.lean)")
    row = rest("project_requests", "POST", {
        "project_id": pid, "parent_id": root, "user_id": user["id"], "author_email": user["email"], "workflow": workflow,
        "scope": scope, "prompt": prompt, "status": "queued", "base_commit": parent["base_commit"] if parent else head})[0]
    branch = branch or thread_branch(row)
    primary = scope.get("path") if any(m["path"] == scope.get("path") for m in modules) else None
    spec = {"project": pid, "commit": start, "branch": branch, "prompt": compose_prompt(workflow, scope, prompt), "primary": primary}
    if workflow == "disprove" and theorems:
        spec["refute"] = theorems[0]
    if source and isinstance(source.get("path"), str) and source["path"].startswith(SOURCES):
        spec["source"] = source["path"]
    job = rest("jobs", "POST", {"user_id": user["id"], "workflow": workflow, "theorems": theorems, "spec": spec,
                                "lean": f"-- project {proj['name']}\n", "project_id": pid, "request_id": row["id"]})[0]
    rest(f"project_requests?id=eq.{row['id']}", "PATCH", {"job_id": job["id"], "branch": branch}, prefer="return=minimal")
    event(pid, user, "request", {"request": row["id"], "workflow": workflow, "scope": {k: scope.get(k) for k in ("kind", "path", "name")}})
    return {**row, "job_id": job["id"], "branch": branch}


# Top-level modules the prover's runtime provides (Mathlib and what it brings along).
PROVIDED = {"Mathlib", "Batteries", "Aesop", "Qq", "ProofWidgets", "Plausible", "LeanSearchClient", "ImportGraph",
            "Cli", "Lean", "Std", "Init", "Lake"}
IMPORT = re.compile(r"^\s*(?:public\s+|private\s+)?import\s+(?:all\s+)?(\S+)\s*$")


def module_name_for(path: str) -> str:
    """The nearest usable module path for a Lean file ("Stoch-Bench q1.lean" -> "Stoch_Bench_q1.lean")."""
    parts = [re.sub(r"[^A-Za-z0-9_]", "_", p) for p in path.removesuffix(".lean").split("/")]
    parts = [("M" + p if not (p[:1].isalpha() or p[:1] == "_") else p) for p in parts if p] or ["Main"]
    if not parts[0][0].isalpha():
        parts[0] = "M" + parts[0]
    return "/".join(parts) + ".lean"


def preflight(pid: str, ref: str, modules: list[dict], path: str | None) -> str | None:
    """Why the file a request points at cannot be worked on as it is, in words that say what to
    change; None when it can. Catches what would otherwise surface minutes later as a failed
    run: a file whose name is not a module name, and an import that nothing provides."""
    if not path or not path.endswith(".lean"):
        return None
    names = {harness_jobs.module(m["path"]): m for m in modules}
    mine = next((m for m in modules if m["path"] == path), None)
    if mine is None:
        if read(pid, path, ref) is None:
            return None
        if path.split("/")[0].removesuffix(".lean") == "Proofs":
            return f"{path}: the folder Proofs is reserved for the verifier's own modules. Move the file to another folder."
        return (f"{path} cannot be a Lean module: a module name has only letters, digits and underscores, and each part "
                f"starts with a letter. Rename it to {module_name_for(path)} (other files then import it as "
                f"{harness_jobs.module(module_name_for(path))}).")
    missing = []
    for line in mine["content"].split("\n"):
        found = IMPORT.match(line)
        if found:
            name = found.group(1)
            if name.split(".")[0] not in PROVIDED and name not in names:
                missing.append(name)
        elif line.strip() and not line.lstrip().startswith(("--", "/-", "module")):
            break
    if missing:
        listed = ", ".join(missing)
        return (f"{path} imports {listed}, which is neither in this project nor part of Mathlib. Add the file "
                f"{missing[0].replace('.', '/')}.lean to the project, or remove the import.")
    return None


def compose_prompt(workflow: str, scope: dict, prompt: str) -> str:
    """Where in the project the request points, in words the agent can act on."""
    kind, path, name = scope.get("kind"), scope.get("path"), scope.get("name")
    lines = []
    if kind == "declaration" and name:
        lines.append(f"This request is about the declaration `{name}` in {path}. Leave the rest of the project as it is unless the task needs otherwise.")
    elif kind == "selection" and path and scope.get("from_line") is not None:
        first = scope["from_line"]
        last = scope.get("to_line") or first
        where = f"line {first}" if first == last else f"lines {first}-{last}"
        lines.append(f"This request is about {where} (1-based) of {path}" + (f":\n{str(scope.get('quote'))[:3000]}" if scope.get("quote") else "."))
        if workflow in harness_jobs.DRAFT:
            lines.append("Put what you draft at that place in the file; keep everything else in the file.")
    elif kind == "file" and path:
        lines.append(f"This request is about the file {path}.")
    source = scope.get("source") if isinstance(scope.get("source"), dict) else None
    if source and source.get("quote"):
        lines.append(f"The passage to formalize, from {source.get('path')}" + (f" ({source.get('label')})" if source.get("label") else "")
                     + f":\n{str(source['quote'])[:6000]}")
    if prompt.strip():
        lines.append(prompt.strip())
    return "\n\n".join(lines)


def job_inputs(job: dict) -> dict:
    """For worker.py: the job as the harness template builder wants it (spec.files from the
    repository at the commit the request was made on, the source as the paper)."""
    spec = dict(job.get("spec") or {})
    pid = spec["project"]
    modules = lean_files(pid, spec["commit"])
    if not modules:
        modules = [{"path": "Main.lean", "content": "import Mathlib\n"}]
    out = {"files": modules, "prompt": spec.get("prompt") or "", "primary": spec.get("primary"), "partial": True}
    if spec.get("refute"):
        out["refute"] = spec["refute"]
    if spec.get("source") and job.get("workflow") in harness_jobs.DRAFT | harness_jobs.INSPECT:
        text = read(pid, spec["source"], spec["commit"])
        if text:
            out["paper"] = {"text": text, "name": spec["source"]}
    return {**job, "spec": out, "lean": modules[0]["content"] or "-- (empty)\n"}


def job_done(job: dict, status: str, result_files: list[dict], report: str | None) -> None:
    """For worker.py: put what the job produced on the request's branch and mark the request."""
    spec = job.get("spec") or {}
    pid, rid = spec.get("project") or job.get("project_id"), job.get("request_id")
    if not pid or not rid:
        return
    patch = {"report": report[:60000] if report else None, "verified": status == "verified"}
    sha = None
    if result_files and status in ("verified", "reported", "failed"):
        label = {"verified": "checked by Lean", "reported": "report", "failed": "unfinished"}[status]
        with lock(pid):
            sha, changed = commit(pid, [{"path": f["path"], "content": f["content"]} for f in result_files],
                                  f"Eureka: {job.get('workflow')} ({label})\n\nRequest {rid}\n\n{(report or '')[:3000]}",
                                  ROBOT, branch=spec.get("branch") or f"eureka/{rid[:13]}", parent=spec.get("commit"))
        patch["result_commit"] = sha
        changed_paths = [f["path"] for f in diff(pid, spec.get("commit"), sha)]
    else:
        changed_paths = []
    if status == "cancelled":
        patch["status"] = "cancelled"
    elif status == "failed" and not changed_paths:
        patch["status"] = "failed"
    elif changed_paths:
        patch["status"] = "suggested"     # something to look at, verified or not
    else:
        patch["status"] = "reported" if report else "failed"
    rest(f"project_requests?id=eq.{rid}", "PATCH", patch, prefer="return=minimal")
    if patch["status"] == "suggested" and status == "verified":
        try:
            auto_accept(pid, rid, job, spec, sha, changed_paths)
        except Exception as error:
            print("auto-accept failed:", type(error).__name__, error, flush=True)
    for hook in after_request:
        try:
            hook(pid, rid, sha)
        except Exception as error:
            print("after-request hook failed:", type(error).__name__, error, flush=True)


after_request: list = []   # callables (project id, request id, commit)


def auto_accept(pid: str, rid: str, job: dict, spec: dict, sha: str, changed_paths: list[str]) -> bool:
    """A project may let results in without review when all of this holds: its members turned
    that on; Lean's kernel verified the result against the statements the request saw; the
    workflow only fills or improves proofs (a draft or a change of statement always waits for a
    person); and nobody has touched the same files on main since."""
    proj = project(pid)
    if not proj.get("auto_accept") or job.get("workflow") not in ("autoprove", "prove", "golf"):
        return False
    row = request_row(pid, rid)
    with lock(pid):
        head = rev(pid)
        if {f["path"] for f in diff(pid, row["base_commit"], head)} & set(changed_paths):
            return False
        changes = [{"path": p, "content": read(pid, p, sha)} for p in changed_paths]
        new, _ = commit(pid, changes, f"Accept Eureka's {row['workflow']} automatically [checked by Lean]\n\nRequest {rid}",
                              ROBOT, extra_parent=sha, expected_head=head or "")
    moved(pid, new)  # The verified result is a merge parent, even when the tree is identical.
    rest(f"project_requests?id=eq.{rid}", "PATCH", {"status": "accepted", "accepted_commit": new,
                                                    "resolved_at": datetime.now(timezone.utc).isoformat()}, prefer="return=minimal")
    event(pid, {"id": row["user_id"], "email": row["author_email"]}, "accepted",
          {"request": rid, "workflow": row["workflow"], "commit": new, "files": changed_paths[:20], "verified": True, "automatic": True})
    return True


def request_row(pid: str, rid: str) -> dict:
    if not ID.match(rid):
        raise Refused("no such request", 404)
    rows = rest(f"project_requests?id=eq.{rid}&project_id=eq.{pid}&select=*")
    if not rows:
        raise Refused("no such request", 404)
    return rows[0]


def suggestion(pid: str, rid: str) -> dict:
    """What a request's run changed, against main as it is now: per file, main's text, the
    text the run started from, and the run's text."""
    row = request_row(pid, rid)
    head = rev(pid)
    if not row.get("result_commit"):
        return {"request": row, "head": head, "files": []}
    out = []
    for change in diff(pid, row["base_commit"], row["result_commit"]):
        if change.get("binary"):
            out.append(change)
            continue
        now = read(pid, change["path"], head) if head else None
        out.append({"path": change["path"], "base": change["before"], "after": change["after"], "before": now,
                    "moved": now != change["before"]})
    return {"request": row, "head": head, "files": out}


def matches_suggestion(pid: str, row: dict, head: str | None, accepted: dict) -> bool:
    """Whether the applied files and the files already in main reproduce the suggested changes."""
    if not row.get("result_commit"):
        return False
    candidate = diff(pid, row["base_commit"], row["result_commit"])
    if any(f.get("binary") for f in candidate) or accepted.keys() - {f["path"] for f in candidate}:
        return False
    for change in candidate:
        path = change["path"]
        content = accepted[path] if path in accepted else (read(pid, path, head) if head else None)
        if content != change["after"]:
            return False
    return True


def resolve(pid: str, user: dict, rid: str, action: str, body: dict) -> dict:
    row = request_row(pid, rid)
    stamp = {"resolved_by": user["id"], "resolved_at": datetime.now(timezone.utc).isoformat()}
    if action == "cancel":
        if row["status"] in ("queued", "running") and row.get("job_id"):
            rest(f"jobs?id=eq.{row['job_id']}", "PATCH", {"cancel_requested_at": stamp["resolved_at"]}, prefer="return=minimal")
        return {"status": row["status"]}
    if action == "reject":
        rest(f"project_requests?id=eq.{rid}", "PATCH", {"status": "rejected", **stamp}, prefer="return=minimal")
        event(pid, user, "rejected", {"request": rid, "workflow": row["workflow"]})
        return {"status": "rejected"}
    accepted = body.get("files")
    if not isinstance(accepted, dict) or not accepted:
        raise Refused("nothing was accepted")
    changes = [{"path": p, "delete": True} if c is None else {"path": p, "content": c} for p, c in accepted.items()]
    with lock(pid):
        head = rev(pid)
        require_unchanged(pid, body.get("base") or row.get("base_commit"), head, [check_path(p) for p in accepted])
        whole = bool(body.get("whole")) and matches_suggestion(pid, row, head, accepted)
        message = (f"Accept Eureka's {row['workflow']}" + ("" if whole else " (in part)")
                   + (" [checked by Lean]" if row.get("verified") and whole else "") + f"\n\nRequest {rid}")
        sha, changed = commit(pid, changes, message, author_of(user),
                              extra_parent=row.get("result_commit") if whole else None, expected_head=head or "")
    if changed:
        moved(pid, sha)
    rest(f"project_requests?id=eq.{rid}", "PATCH", {"status": "accepted", "accepted_commit": sha, **stamp}, prefer="return=minimal")
    event(pid, user, "accepted", {"request": rid, "workflow": row["workflow"], "commit": sha, "files": list(accepted)[:20],
                                  "verified": bool(row.get("verified") and whole)})
    return {"status": "accepted", "head": sha}


# -- Backups ---------------------------------------------------------------------------------

def storage(method: str, path: str, data: bytes | None = None, headers: dict | None = None) -> bytes:
    key = SERVICE_KEY_FILE.read_text().strip()
    request = urllib.request.Request(f"{SUPABASE}/storage/v1/{path}", data=data, method=method,
                                     headers={"apikey": key, "Authorization": f"Bearer {key}", **(headers or {})})
    with urllib.request.urlopen(request, timeout=300) as response:
        return response.read()


def backup_signature(refs: bytes) -> bytes:
    # Bind the receipt to the object store as well as the exact ref names and object IDs.
    lines = sorted(refs.splitlines())
    return hashlib.sha256(b"\0".join([SUPABASE.encode(), BACKUP_BUCKET.encode(), *lines])).hexdigest().encode()


def backup(pid: str, *, force: bool = True) -> int:
    """Upload a bundle of all refs. An incremental round skips an already uploaded snapshot."""
    import fcntl  # The repository server and worker share a Unix filesystem.

    if not BACKUP_BUCKET or not exists(pid):
        return 0
    path = repo(pid)
    # Serialize uploaders across processes. Editors and proof workers can still commit during an upload.
    with (path / "eureka-backup.receipt").open("a+b") as receipt:
        fcntl.flock(receipt, fcntl.LOCK_EX)
        refs = git(path, "for-each-ref", "--format=%(objectname) %(refname)")
        if not refs:
            return 0
        head = git(path, "rev-parse", "--verify", "--quiet", "HEAD", check=False).strip()
        if head:
            refs += head + b" HEAD\n"
        receipt.seek(0)
        if not force and receipt.read() == backup_signature(refs):
            return 0
        with tempfile.TemporaryDirectory() as scratch:
            bundle = Path(scratch) / "repo.bundle"
            git(path, "bundle", "create", str(bundle), "--all")
            # A writer may have moved a ref between the initial read and bundle creation.
            bundled_refs = git(path, "bundle", "list-heads", str(bundle))
            data = bundle.read_bytes()
        # If Storage accepts the bytes and then disconnects, its previous receipt is no longer reliable.
        receipt.seek(0)
        receipt.truncate()
        os.fsync(receipt.fileno())
        storage("POST", f"object/{BACKUP_BUCKET}/{pid}.bundle", data,
                {"Content-Type": "application/octet-stream", "x-upsert": "true"})
        receipt.write(backup_signature(bundled_refs))
        return len(data)


def backup_round(everything: bool = False) -> tuple[int, int]:
    """Copy changed repositories, including branches written by the separate proof worker."""
    done = failed = 0
    for path in sorted(REPOS.glob("*.git")):
        pid = path.name[:-4]
        try:
            if backup(pid, force=everything):
                done += 1
        except Exception as error:
            failed += 1
            print("backup failed:", pid, type(error).__name__, str(error)[:200], flush=True)
    return done, failed


def backup_loop() -> None:
    first = True
    while True:
        try:
            done, failed = backup_round(everything=first)
            if done or failed:
                print(f"backup: {done} repositor{'y' if done == 1 else 'ies'} copied to {BACKUP_BUCKET}" + (f", {failed} failed" if failed else ""), flush=True)
        except Exception as error:
            print("backup round failed:", type(error).__name__, error, flush=True)
        first = False
        time.sleep(BACKUP_EVERY)


# -- HTTP ------------------------------------------------------------------------------------

READ = {"tree", "files", "log", "diff", "requests"}
routes_extra: list = []   # (method, regex, handler(match, user, body, query)) from project_github.py


class Handler(BaseHTTPRequestHandler):
    server_version = "project-git"

    def log_message(self, fmt, *args):
        print(self.command, self.path.split("?")[0], args[1] if len(args) > 1 else "", flush=True)

    def reply(self, status: int, body) -> None:
        raw = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def handle_any(self, method: str) -> None:
        try:
            url = urllib.parse.urlsplit(self.path)
            query = dict(urllib.parse.parse_qsl(url.query))
            body = {}
            if method == "POST":
                length = int(self.headers.get("Content-Length") or 0)
                if length > 12_000_000:
                    raise Refused("too large", 413)
                body = json.loads(self.rfile.read(length) or b"{}")
                if not isinstance(body, dict):
                    raise Refused("expected a JSON object")
            header = self.headers.get("Authorization") or ""
            user = user_of(header[7:].strip() if header.lower().startswith("bearer ") else None)
            if not user:   # nothing here is public: every caller is a signed-in TACC account
                raise Refused("sign in with your TACC account", 401)
            for verb, pattern, handler in routes_extra:
                match = pattern.match(url.path)
                if verb == method and match:
                    return self.reply(200, handler(match, user, body, query, self))
            parts = url.path.strip("/").split("/")
            if len(parts) < 3 or parts[0] != "repo":
                raise Refused("not found", 404)
            self.reply(200, dispatch(method, parts[1], parts[2:], user, body, query))
        except Refused as error:
            self.reply(error.status, {"error": str(error)})
        except harness_jobs.JobError as error:
            self.reply(400, {"error": str(error)})
        except json.JSONDecodeError:
            self.reply(400, {"error": "the request is not JSON"})
        except BrokenPipeError:
            pass
        except Exception as error:
            print("failed:", self.command, self.path.split("?")[0], type(error).__name__, error, flush=True)
            self.reply(500, {"error": "that failed on our side; please try again"})

    def do_GET(self):
        self.handle_any("GET")

    def do_POST(self):
        self.handle_any("POST")


def dispatch(method: str, pid: str, rest_of: list[str], user: dict | None, body: dict, query: dict):
    if user:
        # Someone is in a project: keep the prover's warm pods up (worker.py's pool reads this).
        try:
            (HERE / "warm").mkdir(mode=0o700, exist_ok=True)
            (HERE / "warm" / "activity").touch()
        except OSError:
            pass
    proj = project(pid)
    role = role_in(proj, user)
    if role is None:
        raise Refused("sign in to open this project" if not user else "this project is not shared with you", 401 if not user else 403)
    action = rest_of[0]
    writer = role in ("owner", "editor")
    if method == "GET":
        if not exists(pid) or not rev(pid):
            if action in ("tree", "files"):
                return {"head": None, "files": [], "paths": [], "role": role, "owner": proj["user_id"]}
            if action == "log":
                return {"head": None, "commits": []}
        ref = query.get("ref") or MAIN
        if action == "file":
            head = rev(pid, ref)
            text = read(pid, query.get("path") or "", head) if head else None
            if text is None:
                raise Refused("no such file", 404)
            return {"head": head, "role": role, "owner": proj["user_id"], "path": query["path"], "content": text}
        if action == "tree":
            head, entries = tree(pid, ref)
            return {"head": head, "role": role, "owner": proj["user_id"], "files": [{"path": e["path"], "size": e["size"]} for e in entries]}
        if action == "files":
            head, entries = files(pid, ref)
            listed = tree(pid, head)[1] if head else []
            return {"head": head, "role": role, "owner": proj["user_id"], "files": entries, "paths": [{"path": e["path"], "size": e["size"]} for e in listed]}
        if action == "log":
            head = rev(pid, ref)
            commits = log(pid, head, query.get("path") or None, int(query.get("limit") or 100)) if head else []
            return {"head": head, "commits": commits}
        if action == "diff":
            old = rev(pid, query["from"]) if query.get("from") else None
            new = rev(pid, query.get("to") or MAIN)
            if (old is None and query.get("from")) or (new is None and query.get("to")):
                raise Refused("no such version", 404)
            if query.get("parent") and new:   # what one commit changed
                first = git(repo(pid), "rev-parse", "--verify", "--quiet", new + "^", check=False).decode().strip()
                old = first or None
            return {"from": old, "to": new, "files": diff(pid, old, new)}
        if action == "requests" and len(rest_of) == 2:
            return suggestion(pid, rest_of[1])
        raise Refused("not found", 404)
    if not user:
        raise Refused("sign in first", 401)
    if not writer:
        raise Refused("you can read this project but not change it", 403)
    if action == "init":
        return {"head": init(pid, user)}
    if not exists(pid):
        init(pid, user)
    if action == "commit":
        return save(pid, user, body)
    if action == "restore":
        return restore(pid, user, body)
    if action == "sources":
        return add_source(pid, user, body)
    if action == "requests" and len(rest_of) == 1:
        return ask(pid, proj, user, body)
    if action == "requests" and len(rest_of) == 3 and rest_of[2] in ("accept", "reject", "cancel"):
        return resolve(pid, user, rest_of[1], rest_of[2], body)
    raise Refused("not found", 404)


def main() -> int:
    parser = argparse.ArgumentParser(description="Serve Eureka project repositories or recover a project backup.")
    commands = parser.add_subparsers(dest="command")
    commands.add_parser("backup", help="Copy all project repositories to storage")
    fetch = commands.add_parser("fetch-backup", help="Download a project's Git bundle")
    fetch.add_argument("project_id")
    fetch.add_argument("destination", type=Path)
    args = parser.parse_args()
    if args.command == "fetch-backup" and not ID.fullmatch(args.project_id):
        parser.error("expected a project UUID")
    if args.command and not BACKUP_BUCKET:
        parser.error("set BACKUP_BUCKET to the project backup bucket")

    SERVICE_KEY_FILE.read_text()
    REPOS.mkdir(mode=0o700, parents=True, exist_ok=True)
    if args.command == "backup":
        copied, failed = backup_round(everything=True)
        print(f"copied {copied}, failed {failed}")
        return 1 if failed else 0
    if args.command == "fetch-backup":
        args.destination.write_bytes(storage("GET", f"object/{BACKUP_BUCKET}/{args.project_id}.bundle"))
        print("saved", args.destination)
        return 0
    if BACKUP_BUCKET:
        threading.Thread(target=backup_loop, daemon=True).start()
    try:
        import project_github  # noqa: F401  (registers its routes and hooks)
    except ImportError:
        pass
    print(f"project git on 127.0.0.1:{PORT}; repositories in {REPOS}", flush=True)
    with ThreadingHTTPServer(("127.0.0.1", PORT), Handler) as server:
        server.serve_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
