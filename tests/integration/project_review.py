"""Prepare a reported project suggestion through the real worker delivery path in the local fixture."""
import json
import os
from pathlib import Path
import sys
import time
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import project_git as projects
import worker


def finish_stopped_reply(pid, parent_id):
    query = f"?project_id=eq.{pid}&status=eq.queued&cancel_requested_at=not.is.null&select=id,request_id"
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        for job in worker.api("GET", query):
            if job.get("request_id") and projects.request_row(pid, job["request_id"])["parent_id"] == parent_id:
                assert worker.claim(False, {}, has_slot=False) is None
                saved, = worker.api("GET", f"?id=eq.{job['id']}")
                assert saved["status"] == "cancelled" and saved["started_at"] is None
                assert projects.request_row(pid, job["request_id"])["status"] == "cancelled"
                return
        time.sleep(0.25)
    raise TimeoutError("The signed-in project did not cancel its follow-up")


def main():
    if urlsplit(os.environ["SUPABASE_URL"]).hostname != "127.0.0.1":
        raise ValueError("Use the disposable project database")
    if sys.argv[1:2] == ["--finish-stopped-reply"]:
        return finish_stopped_reply(*sys.argv[2:])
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
    print(json.dumps({"project": pid, "request": request["id"], "base": base, "result_commit": saved["result_commit"],
                      "path": path, "before": before, "after": after}))


if __name__ == "__main__":
    main()
