"""Prepare a reported project suggestion through the real worker delivery path in the local fixture."""
import json
import os
from pathlib import Path
import sys
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import project_git as projects
import worker


def main():
    if urlsplit(os.environ["SUPABASE_URL"]).hostname != "127.0.0.1":
        raise ValueError("Use the disposable project database")
    project, = projects.rest("engine_projects?name=eq.Proof%20pair&select=id,name,user_id")
    user = {"id": project["user_id"], "email": "proof-reader@example.test"}
    pid = project["id"]
    projects.rest("prover_access?on_conflict=username", "POST", {"username": "proof_reader", "status": "approved"},
                  prefer="resolution=merge-duplicates,return=minimal")
    path = "Review.lean"
    before = "theorem reviewed : True := sorry\n"
    after = "theorem reviewed : True := trivial\n"
    base = projects.save(pid, user, {"changes": [{"path": path, "content": before}]})["head"]
    request = projects.ask(pid, project, user, {"workflow": "autoprove", "theorems": ["reviewed"],
                                                "scope": {"kind": "file", "path": path}})
    job, = worker.api("PATCH", f"?id=eq.{request['job_id']}&status=eq.queued", {"status": "running"})
    inputs = projects.job_inputs(job)
    assert next(f["content"] for f in inputs["spec"]["files"] if f["path"] == path) == before
    worker.finish(job, "reported", "Review candidate ready", report="Review this candidate.",
                  files=[{"path": path, "content": after}])
    saved = projects.request_row(pid, request["id"])
    assert saved["status"] == "suggested" and saved["verified"] is False
    print(json.dumps({"project": pid, "request": request["id"], "base": base, "path": path, "before": before, "after": after}))


if __name__ == "__main__":
    main()
