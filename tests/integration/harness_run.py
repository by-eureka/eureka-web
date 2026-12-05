"""Check one controller run from each outcome family with Web and VS Code.

Run on Linux with Docker, the matching Lean SDK, HARNESS_IMAGE and HARNESS_PACKAGES:
    python3 tests/integration/harness_run.py /path/to/eureka /path/to/eureka-vscode
Build the harness debug binary and run npm ci && npm run compile in the extension first.
"""
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from threading import Thread

WEB = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(WEB))
import harness_jobs
import worker

TARGET = "Proofs/Solution.lean"
OPEN = "theorem demo : 1 + 1 = 2 := by sorry\n"
PROOF = "theorem demo : 1 + 1 = 2 := by decide\n"
LONG_PROOF = "theorem demo : 1 + 1 = 2 := by\n  show 1 + 1 = 2\n  decide\n"
NOTE = "Reviewed the submitted theorem."


def check_run(controller, extension, run, server, workflow, initial, candidate, verdict, web_status):
    from lifecycle import call

    template = run / "problem"
    store = run / "store"
    store.mkdir(parents=True)
    trace = run / "trace.jsonl"
    built = harness_jobs.build({"workflow": workflow, "lean": initial, "theorems": ["demo"]}, template, controller)
    turns = 0

    def respond(body):
        nonlocal turns
        turns += 1
        if turns == 1:
            return [call("lean_check", {"text": "example : 1 + 1 = 2 := rfl"})]
        assert turns == 2, f"{workflow} unexpectedly requested turn {turns}"
        output = [item["output"] for item in body["input"] if item.get("type") == "function_call_output"][-1]
        assert json.loads(output)[0]["success"], output
        if workflow == "review":
            return [call("finish_report", {"note": NOTE})]
        write = call("write_file", {"path": TARGET, "content": candidate})
        return [write, call("submit", {})] if workflow == "autoprove" else [write]

    server.respond = respond
    command = [controller / "harness/target/debug/harness", "--template", template, "--store", store,
               "--trace", trace, "--packages", os.environ["HARNESS_PACKAGES"], "--image", os.environ["HARNESS_IMAGE"],
               "--beam-skill", controller / "lean-beam/skills/lean-beam", "--base-url", f"http://127.0.0.1:{server.server_port}",
               "--no-bearer-auth", "--model", "scripted", "--max-turns", "2", "--logprobs=false", *built["args"]]
    if workflow == "golf":
        command.append("--verify-shorter-at-limit")
    result = subprocess.run(command, cwd=controller, text=True, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, timeout=420)
    assert not server.errors, server.errors
    assert result.returncode == (2 if verdict == "rejected" else 0), result.stdout
    assert turns == 2, result.stdout

    record_path, = store.glob("pool-*/attempts/*/result.json")
    record = json.loads(record_path.read_text())
    terminal, = [e for e in map(json.loads, trace.read_text().splitlines()) if e["event"] == "attempt_end"]
    assert record["workflow"] == workflow and record["status"] == verdict, record
    assert terminal["attempt"] == record["id"] and terminal["status"] == verdict, terminal
    assert terminal["candidate"] == record["candidate"], terminal
    assert (template / TARGET).read_text() == initial
    winners = list(store.glob("pool-*/results/**/winner/project"))
    assert len(winners) == int(verdict == "verified"), winners

    observed = harness_jobs.collect(run, result.stdout)
    assert observed["status"] == web_status, observed
    assert observed["files"] == [{"path": TARGET, "content": candidate}], observed
    if workflow == "review":
        assert observed["report"] == NOTE, observed
    live = worker.read_trace(trace, worker.new_trace_state(built["sources"]))
    assert live["agents"][record["id"]]["status"] == verdict, live["agents"]
    assert live["tracker"].files(record["id"]) == {TARGET: candidate}
    subprocess.run(["node", WEB / "tests/integration/harness_reader.cjs", extension, run, record["id"],
                    verdict], input=json.dumps(observed), text=True, check=True)
    print(f"{workflow}: controller {verdict}, Web {web_status}, VS Code {verdict}", flush=True)


def main():
    controller, extension = (Path(arg).resolve() for arg in sys.argv[1:])
    sys.path.insert(0, str(controller / "harness/tests"))
    from lifecycle import Model

    with tempfile.TemporaryDirectory(prefix="eureka-cross-repo-") as directory, ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
        server.errors = []
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            for workflow, source, candidate, verdict, web_status in (
                ("autoprove", OPEN, PROOF, "verified", "verified"),
                ("review", OPEN, OPEN, "reported", "reported"),
                ("golf", LONG_PROOF, OPEN, "rejected", "none"),
            ):
                check_run(controller, extension, Path(directory) / workflow, server, workflow, source, candidate, verdict, web_status)
        finally:
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    main()
