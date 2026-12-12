"""Check one controller run from each outcome family with Web and VS Code.

Run on Linux with Docker, the matching Lean SDK, HARNESS_IMAGE and HARNESS_PACKAGES:
    python3 tests/integration/harness_run.py /path/to/eureka /path/to/eureka-vscode
Build the harness debug binary, install its harness/tests/requirements.txt in a test venv,
and run npm ci && npm run compile in the extension first.
Pass --engine-contract under Engine's core_gateway to verify lifted, repaired and simplified proofs.
"""
import argparse
from http.server import ThreadingHTTPServer
import json
import os
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
from threading import Thread
from urllib.request import Request, urlopen
from jsonschema import Draft202012Validator

WEB = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(WEB))
import harness_jobs
import worker
from harness_resume import restart_before_delivery

TARGET = "Proofs/Solution.lean"
REFUTATION = "Proofs/EurekaRefutationSolution.lean"
OPEN = "theorem demo : 1 + 1 = 2 := by sorry\n"
PROOF = "theorem demo : 1 + 1 = 2 := by decide\n"
LONG_PROOF = "theorem demo : 1 + 1 = 2 := by\n  show 1 + 1 = 2\n  decide\n"
NOTE = "Reviewed the submitted theorem."


def engine_tool(tool, args):
    body = dict(args, environment=os.environ["EUREKA_ENGINE_ENVIRONMENT"])
    url = os.environ["EUREKA_ENGINE_URL"].rstrip("/") + "/api/v1/" + tool
    req = Request(url, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    with urlopen(req, timeout=30) as response:
        result = json.load(response)
    assert not result["lean_messages"]["errors"] and not result["tool_messages"]["errors"], result
    return result


def engine_result(catalog, name):
    case, = (case for case in json.loads(catalog.read_text())["additional_cases"]
             if case["name"] == name)
    return case, engine_tool(case["tool"], case["args"])


def lifted_proof(catalog):
    case, result = engine_result(catalog, "lifting a proof inside a term-local open")
    assert result["lemma_names"] == case["expected"]["lemma_names"], result
    candidate = result["content"]
    marker = case["contains"]
    assert candidate.count(marker) == 1, candidate
    statement, _ = marker.rsplit(" := ", 1)
    return candidate.replace(marker, statement + " := sorry"), candidate, result["lemma_names"]


def repair_local_bindings(source, names, tactics):
    return engine_tool("repair_proofs", {
        "content": source, "names": names,
        "repairs": ["apply_terminal_tactics"], "terminal_tactics": tactics,
    })


def repaired_local_proofs(case, erased):
    for field, value in case.get("expected", {}).items():
        assert erased[field] == value, erased
    if "contains" in case:
        assert case["contains"] in erased["content"], erased
    names = case["unfinished"]
    repaired = repair_local_bindings(erased["content"], names, case["repair"]["terminal_tactics"])
    assert repaired["okay"] is True, repaired
    assert repaired["repair_stats"]["apply_terminal_tactics"] == case["repair"]["applied"], repaired
    job = {"workflow": "autoprove", "lean": erased["content"], "theorems": names}
    return job, repaired["content"] + "\n" + case["consumer"] + "\n"


def mutual_lifted_proofs(catalog):
    case, result = engine_result(catalog, "lift selected mutual proofs with separate global references")
    proof = result["content"] + "\n" + case["consumer"] + "\n"
    names = case["args"]["names"]
    assert result["lemma_names"] == case["expected"]["lemma_names"], result
    assert case["contains"] in result["content"], result
    challenge = engine_tool("theorem2sorry", {"content": case["args"]["content"], "names": names})
    checked = engine_tool("check", {"content": challenge["content"]})
    assert set(checked["failed_declarations"]) == set(names), checked
    verified = engine_tool("verify_proof", {"content": proof, "formal_statement": challenge["content"]})
    assert verified["okay"] and not verified["failed_declarations"], verified
    return {"workflow": "autoprove", "lean": challenge["content"], "theorems": names}, proof


def extracted_proof_project(catalog):
    case, result = engine_result(catalog, "extract a proof with declarations named by term-local opens")
    theorem = case["document"]
    document = result["documents"][theorem]
    for field, value in case["expected"]["documents"][theorem].items():
        assert document[field] == value, document
    dependency = document["content"]
    assert "def unrelated" not in dependency, dependency

    primary, helper = "Demo/Main.lean", "Demo/Basic.lean"
    header = "import Demo.Basic\n\n"
    challenge = header + "theorem demo : True := by sorry\n"
    solution = header + f"theorem demo : True := {theorem}\n" + case["consumer"] + "\n"
    job = {"workflow": "autoprove", "theorems": ["demo"], "spec": {"primary": primary, "files": [
        {"path": primary, "content": challenge},
        {"path": helper, "content": dependency},
    ]}}
    return job, {primary: solution, helper: dependency}


def check_partial_repair_is_rejected(controller, base, job, tactics):
    first, second = job["theorems"]
    partial = repair_local_bindings(job["lean"], [first], tactics)
    checked = engine_tool("check", {"content": partial["content"]})
    assert checked["failed_declarations"] == [second], checked
    check_sorry_rejection(controller, base, partial["content"], second)


def check_sorry_rejection(controller, base, content, unfinished):
    candidate = base / "partial.lean"
    candidate.write_text(content)
    store = base / "partial-store"
    store.mkdir()
    result = subprocess.run(
        [controller / "harness/target/debug/harness", "--template", base / "problem",
         "--store", store, "--packages", os.environ["HARNESS_PACKAGES"],
         "--trace", base / "partial-trace.jsonl", "--verify-only", candidate],
        capture_output=True, text=True, timeout=120,
    )
    assert result.returncode != 0, result.stdout
    receipt, = store.glob("pool-*/attempts/reverification/result.json")
    rejected = json.loads(receipt.read_text())
    schema = json.loads((controller / "harness/contracts/v1/reverification-result.schema.json").read_text())
    Draft202012Validator(schema).validate(rejected)
    assert rejected["status"] == "rejected" and "sorryAx" in rejected["detail"], rejected
    assert not list(store.glob("pool-*/results/**/winner/project"))
    print(f"{base.parent.name}: Comparator rejected the candidate with {unfinished} unfinished", flush=True)


def export_recovery(base, recheck, destination, job, expected, rejected_tool):
    """Copy the controller's published files and the inputs a fresh worker uses to recover them."""
    winner, = recheck.glob("store/pool-*/results/**/winner/project")
    pool, = recheck.glob("store/pool-*")
    meta = base / "meta.json"
    original = json.loads(meta.read_text())["files"]
    paths = [meta, base / "run/trace.jsonl"]
    paths.extend(base / "problem" / name for name in original)
    for source in (pool / "source", winner):
        manifest = source / "proof-files.json"
        if manifest.is_file():
            paths.append(manifest)
    paths.extend(winner / name for name in expected)
    if job["workflow"] == "disprove":
        prepared, = (base / "run/store").glob("pool-*/source")
        paths.append(prepared / "proof-files.json")
        paths.extend(prepared / name for name in expected)
    for source in paths:
        target = destination / "launch" / source.relative_to(base)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
    inputs = {**job, "lean": (base / "problem" / original[0]).read_text()}
    (destination / "expected.json").write_text(json.dumps({"job": inputs, "files": [
        {"path": name, "content": content} for name, content in expected.items()], "rejected_tool": rejected_tool}))


def check_run(controller, extension, base, server, job, expected, verdict, web_status, contract, export, *, compact=False, patch=None):
    from lifecycle import call, context_error, message

    job_id = base.parent.name
    template = base / "problem"
    run = base / "run"
    store = run / "store"
    store.mkdir(parents=True)
    trace = run / "trace.jsonl"
    workflow = job["workflow"]
    built = harness_jobs.build(job, template, controller)
    (base / "meta.json").write_text(json.dumps({"files": built["files"], "workflow": workflow}))
    live = worker.new_trace_state(worker.sources_of(base))
    turns = 0
    overflowed = False
    summaries = 0
    abandoned_body = None
    abandoned_note = "Abandoned partial response."
    progress_note = "Check the goal after the context handoff."
    handoff = "The arithmetic check passed. Continue the proof in the two-file project."

    def respond(body):
        nonlocal turns, overflowed, summaries, abandoned_body
        server.stream_prefix = []
        server.response_extra = {}
        if body["tool_choice"] == "none":
            assert compact and overflowed and summaries == 0
            summaries += 1
            server.response_extra = {"usage": {"input_tokens": 31, "input_tokens_details": {"cached_tokens": 8},
                                               "output_tokens": 12, "output_tokens_details": {"reasoning_tokens": 3}}}
            return [message(handoff)]
        if turns == 1 and not overflowed:
            output = [item["output"] for item in body["input"] if item.get("type") == "function_call_output"][-1]
            probes = json.loads(output)
            assert probes[0]["success"], probes[0]
            if compact:
                assert [r["success"] for r in probes] == [True, False, True]
                assert probes[-1]["truncated"] and len(output.encode()) <= 64 * 1024
                overflowed = True
                return context_error()
        if overflowed:
            assert summaries == 1 and handoff in json.dumps(body["input"])
            if abandoned_body is None:
                abandoned_body = body
                server.stream_prefix = [{"type": "response.output_text.delta", "delta": abandoned_note}]
                server.disconnect_once = True
                return []
            assert body == abandoned_body
        turns += 1
        if turns == 1:
            commands = ["example : 1 + 1 = 2 := rfl"]
            if compact:
                commands.extend(["#check absent_probe_fixture", "#check Nat -- " + "λ" * 36000])
            calls = [call("read_file", None)] if job_id == "autoprove" else []
            return [*calls, call("lean_check", {"commands": commands})]
        assert turns == 2, f"{workflow} unexpectedly requested turn {turns}"
        if workflow == "review":
            return [call("finish_report", {"note": NOTE})]
        if patch:
            edits = [call("apply_patch", {"patch": patch})]
        else:
            edits = [call("write_file", {"path": p, "content": content})
                     for p, content in expected.items() if content != built["sources"].get(p)]
        if workflow in ("autoprove", "disprove"):
            edits.append(call("submit", {}))
        if compact:
            server.stream_prefix = [{"type": "response.reasoning_summary_text.delta", "delta": progress_note}]
            edits.insert(0, {"type": "reasoning", "id": "proof-summary", "summary": [
                {"type": "summary_text", "text": progress_note}]})
        return edits

    server.respond = respond
    command = [controller / "harness/target/debug/harness", "--template", template, "--store", store,
               "--trace", trace, "--packages", os.environ["HARNESS_PACKAGES"], "--image", os.environ["HARNESS_IMAGE"],
               "--beam-skill", controller / "lean-beam/skills/lean-beam", "--base-url", f"http://127.0.0.1:{server.server_port}",
               "--no-bearer-auth", "--model", "scripted", "--max-turns", "2", "--logprobs=false", *built["args"]]
    if workflow == "golf":
        command.append("--verify-shorter-at-limit")
    with subprocess.Popen(command, cwd=controller, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as process:
        (run / "pid").write_text(str(process.pid))
        try:
            log, _ = process.communicate(timeout=420)
        except subprocess.TimeoutExpired:
            process.kill()
            process.communicate()
            raise
    assert not server.errors, server.errors
    assert process.returncode == (2 if verdict == "rejected" else 0), log
    assert turns == 2 and summaries == int(compact), log

    record_path, = store.glob("pool-*/attempts/*/result.json")
    record = json.loads(record_path.read_text())
    terminal, = [e for e in map(json.loads, trace.read_text().splitlines()) if e["event"] == "attempt_end"]
    contract.validate(record)
    contract.validate(terminal)
    assert record["workflow"] == workflow and record["status"] == verdict, record
    assert terminal["attempt"] == record["id"] and terminal["status"] == verdict, terminal
    assert terminal["candidate"] == record["candidate"], terminal
    for path, original in built["sources"].items():
        assert (template / path).read_text() == original, path
    winners = list(store.glob("pool-*/results/**/winner/project"))
    assert len(winners) == int(verdict == "verified"), winners

    observed = harness_jobs.collect(run, log)
    assert observed["status"] == web_status, observed
    assert observed["files"] == [{"path": path, "content": text} for path, text in expected.items()], observed
    if workflow == "review":
        assert observed["report"] == NOTE, observed
    worker.read_run_trace(run, live)
    assert live["agents"][record["id"]]["status"] == verdict, live["agents"]
    assert live["tracker"].files(record["id"]) == expected
    if workflow == "disprove":
        edit, = [e["data"] for e in live["pending"] if e["event"] == "tool" and
                 e["data"].get("name") == "write_file" and not e["data"]["error"]]
        assert {file["path"]: file["content"] for file in edit["changed"]} == expected
    # The two proof calls each use 11 input and 7 output tokens. A context handoff
    # is a third billable model call, while the number of proof turns stays at two.
    usage = {"input_tokens": 53, "cached_input_tokens": 8, "output_tokens": 26, "reasoning_tokens": 3} if compact else {
        "input_tokens": 22, "cached_input_tokens": 0, "output_tokens": 14, "reasoning_tokens": 0}
    assert live["run_end"] == record["usage"] == live["usage"] == live["agents"][record["id"]]["usage"] == usage
    assert live["turns"] == record["turns"] == turns
    rejected_tool = None
    if job_id == "autoprove":
        rejected, = [e["data"] for e in live["pending"] if e["event"] == "tool" and e["data"]["name"] == "read_file"]
        assert rejected["error"] and rejected["arguments"] == "null", rejected
        assert rejected["output"] == "ERROR: tool arguments must be a JSON object", rejected
        rejected_tool = {field: rejected[field] for field in ("name", "arguments", "output")}
    preview = None
    if compact:
        replay = worker.new_trace_state(built["sources"])
        for event in map(json.loads, trace.read_text().splitlines()):
            worker.note_event(replay, event)
            if event["event"] == "request_retry":
                retrying, = worker.progress_record(replay, None)["agents"]
                assert retrying["phase"] == "retrying" and "thinking" not in retrying, retrying
            if event["event"] == "request_start" and event["try"] == 2:
                preview, = worker.progress_record(replay, None)["agents"]
                break
        assert preview and preview["stream_turn"] == 2 and preview["streaming"] == "reasoning", preview
        assert preview["thinking"] == progress_note, preview
        agent = replay["agents"][record["id"]]
        capture = Path(agent["artifacts"]) / f"stream-{agent['request_number']:04}.jsonl"
        rows = [json.loads(line) for line in capture.read_text().splitlines()]
        deltas = [(row["try"], json.loads(row["data"]).get("delta")) for row in rows if row["event"] == "sse"]
        assert [(n, text) for n, text in deltas if text] == [(1, abandoned_note), (2, progress_note)], deltas
        completed, = [r for r in live["pending"] if r["event"] == "model" and r["turn"] == 2]
        assert completed["data"]["reasoning"] == progress_note, completed
    comparison = {"paths": list(expected), "result": observed, "usage": usage, "turns": turns, "preview": preview,
                  "probes": [e for e in live["pending"] if e["event"] == "tool" and e["data"].get("name") == "lean_check"]}
    explicit_tool_turns = (controller / "harness/contracts/v1/tool-turns.jsonl").is_file()
    if explicit_tool_turns:
        assert [e["turn"] for e in comparison["probes"]] == [1], comparison["probes"]
    if patch:
        edits = [e for e in live["pending"] if e["event"] in ("tool_start", "tool") and e["data"].get("name") == "apply_patch"]
        assert [e["event"] for e in edits] == ["tool_start", "tool"], edits
        if explicit_tool_turns:
            assert [e["turn"] for e in edits] == [2, 2], edits
        assert edits[1]["data"]["error"] is False
        assert {f["path"]: f["content"] for f in edits[1]["data"]["changed"]} == expected
        for e in edits:
            assert e["data"]["summary"] == {"paths": list(expected), "added": 2, "removed": 2}, e
        comparison["patchEvents"] = edits
    subprocess.run(["node", WEB / "tests/integration/harness_reader.cjs", extension, run, record["id"], verdict],
                   input=json.dumps(comparison), text=True, check=True)
    if len(expected) > 1 and verdict == "verified":
        # A file lost in transit must never become a partial verified project on Web.
        dependency = built["files"][1]
        file = winners[0] / dependency
        file.parent.chmod(0o700)
        file.unlink()
        incomplete = harness_jobs.collect(run, log)
        assert incomplete["status"] == "none" and not incomplete["files"], incomplete
        assert dependency in incomplete["report"], incomplete
    if workflow in ("autoprove", "disprove"):
        # The Web worker uses the captured attempt and its original template when it has to
        # recheck a submitted proof. The model is idle and only the fresh verifier can publish.
        assert record["id"] in live["submitted"], live["submitted"]
        winners[0].parent.rename(base / "original-winner")
        assert harness_jobs.collect(run, log)["status"] == "none"
        artifacts = Path(live["agents"][record["id"]]["artifacts"])
        restart_before_delivery(base.parents[2], controller, job_id, artifacts, observed["files"], workflow=workflow)
        check_dir = base / ("recheck-" + record["id"])
        receipt, = check_dir.glob("store/pool-*/attempts/reverification/result.json")
        verified = json.loads(receipt.read_text())
        schema = json.loads((controller / "harness/contracts/v1/reverification-result.schema.json").read_text())
        Draft202012Validator(schema).validate(verified)
        assert verified["status"] == "verified" and verified["detail"] is None, verified
        assert harness_jobs.read_candidate(verified["candidate"], list(expected)) == observed["files"]
        assert (receipt.parent / "verification.txt").is_file()
        assert turns == 2 and not server.errors
        if export is not None:
            export_recovery(base, check_dir, export / job_id, job, expected, rejected_tool)
    print(f"{job_id}: controller {verdict}, Web {web_status}, VS Code {verdict}", flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("controller", type=Path)
    parser.add_argument("extension", type=Path)
    parser.add_argument("--export-recovery", type=Path)
    parser.add_argument("--engine-contract", type=Path, help="Use proofs from Engine's tool-result catalog")
    args = parser.parse_args()
    controller, extension = args.controller.resolve(), args.extension.resolve()
    worker.EUREKA = controller
    worker.PACKAGES = Path(os.environ["HARNESS_PACKAGES"]).resolve()
    sys.path.insert(0, str(controller / "harness/tests"))
    from lifecycle import Model
    schema = json.loads((controller / "harness/contracts/v1/attempt-result.schema.json").read_text())
    Draft202012Validator.check_schema(schema)
    contract = Draft202012Validator(schema)

    if args.engine_contract:
        open_proof, verified_proof, theorems = lifted_proof(args.engine_contract)
    else:
        open_proof, verified_proof, theorems = OPEN, PROOF, ["demo"]
    with tempfile.TemporaryDirectory(prefix="eureka-cross-repo-") as directory, ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
        server.errors = []
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            for workflow, source, candidate, names, verdict, web_status in (
                ("autoprove", open_proof, verified_proof, theorems, "verified", "verified"),
                ("review", OPEN, OPEN, ["demo"], "reported", "reported"),
                ("golf", LONG_PROOF, OPEN, ["demo"], "rejected", "none"),
            ):
                job = {"workflow": workflow, "lean": source, "theorems": names}
                check_run(controller, extension, Path(directory) / "runs" / workflow / "launch", server, job,
                          {TARGET: candidate}, verdict, web_status, contract, args.export_recovery)
            if args.engine_contract:
                case, result = engine_result(
                    args.engine_contract, "disproof preserves individual scopes in mutual and generated declarations",
                )
                for field, value in case["expected"].items():
                    assert result[field] == value, result
                theorem = "localSecond"
                assert result["disproof_outcomes"][theorem] == "negation_proved", result
                job = {"workflow": "disprove", "lean": result["content"], "theorems": [theorem]}
                solution = ("import Proofs.Challenge\n\n"
                            f"theorem EurekaRefutation.refutation : {result['negated'][theorem]} := by\n"
                            "  exact id\n")
                check_run(controller, extension, Path(directory) / "runs/engine-scope-refutation/launch",
                          server, job, {REFUTATION: solution}, "verified", "verified", contract, args.export_recovery)
                for run_id, name, theorem in (
                    ("engine-repair", "close different open goals with different terminal tactics", "pairing"),
                    ("engine-branch-repair", "close an open named tactic branch", "answer"),
                ):
                    case, result = engine_result(args.engine_contract, name)
                    assert result["okay"] is True, result
                    assert result["repair_stats"]["apply_terminal_tactics"] == (
                        case["expected"]["repair_stats"]["apply_terminal_tactics"]
                    ), result
                    assert case["contains"] in result["content"], result
                    job = {"workflow": "autoprove", "lean": case["formal_statement"], "theorems": [theorem]}
                    check_run(controller, extension, Path(directory) / "runs" / run_id / "launch", server, job,
                              {TARGET: result["content"]}, "verified", "verified", contract, args.export_recovery)
                case, result = engine_result(args.engine_contract, "simplify unused tactics without changing proof layout")
                assert result["content"] == case["expected"]["content"], result
                assert result["simplification_stats"]["remove_unused_tactics"] == (
                    case["expected"]["simplification_stats"]["remove_unused_tactics"]
                ), result
                job = {"workflow": "autoprove", "lean": case["formal_statement"], "theorems": ["pair"]}
                solution = result["content"] + "\n" + case["consumer"] + "\n"
                check_run(controller, extension, Path(directory) / "runs/engine-simplified-layout/launch", server, job,
                          {TARGET: solution}, "verified", "verified", contract, args.export_recovery)
                for run_id, name, theorem in (
                    ("engine-merge", "merge declarations across renamed Lean universes", "identity"),
                    ("engine-merge-type", "merge an unfolded theorem into the original challenge", "first"),
                ):
                    case, result = engine_result(args.engine_contract, name)
                    challenge = case["args"]["documents"][0]
                    solution = result["content"] + "\n" + case["consumer"] + "\n"
                    job = {"workflow": "autoprove", "lean": challenge, "theorems": [theorem]}
                    check_run(controller, extension, Path(directory) / "runs" / run_id / "launch", server, job,
                              {TARGET: solution}, "verified", "verified", contract, args.export_recovery)
                case, result = engine_result(
                    args.engine_contract, "merge convertible proofs while preserving the original simp rewrite",
                )
                theorem = "mergeSimpWitness"
                witness = case["consumer"].replace("example ", f"theorem {theorem} ", 1)
                statement, separator, _ = witness.partition(" := by")
                assert separator, witness
                challenge = case["args"]["documents"][1] + "\n" + statement + " := sorry\n"
                solution = result["content"] + "\n" + witness + "\n"
                job = {"workflow": "autoprove", "lean": challenge, "theorems": [theorem]}
                check_run(controller, extension, Path(directory) / "runs" / "engine-merge-simp" / "launch",
                          server, job, {TARGET: solution}, "verified", "verified", contract, args.export_recovery)
                case, result = engine_result(
                    args.engine_contract, "erase a definition while preserving universe parameter order",
                )
                assert case["contains"] in result["content"], result
                name = "erasureWitness"
                statement = (f"theorem {name} :\n"
                             "    (UniverseErasure.answer.helper.{2, 3, 5} PUnit.unit PUnit.unit).1 =\n"
                             "      (PUnit.unit : PUnit.{3})")
                prefix = result["content"] + "\n" + case["consumer"] + "\n" + statement
                job = {"workflow": "autoprove", "lean": prefix + " := sorry\n", "theorems": [name]}
                check_run(controller, extension, Path(directory) / "runs" / "engine-erasure" / "launch",
                          server, job, {TARGET: prefix + " := rfl\n"}, "verified", "verified",
                          contract, args.export_recovery)
                for run_id, name in (
                    ("engine-generated-repair", "erase a written have in a generated theorem"),
                    ("engine-mutual-erasure", "preserve different inferred binding types in a mutual proof block"),
                ):
                    case, erased = engine_result(args.engine_contract, name)
                    job, solution = repaired_local_proofs(case, erased)
                    base = Path(directory) / "runs" / run_id / "launch"
                    check_run(controller, extension, base, server, job, {TARGET: solution},
                              "verified", "verified", contract, args.export_recovery)
                    if run_id == "engine-mutual-erasure":
                        check_partial_repair_is_rejected(controller, base, job, case["repair"]["terminal_tactics"])
                case, result = engine_result(
                    args.engine_contract, "copy a macro tactic that renames an unnamed hypothesis",
                )
                assert result["lemma_names"] == case["expected"]["lemma_names"], result
                assert case["contains"] in result["content"], result
                job = {"workflow": "autoprove", "lean": case["formal_statement"], "theorems": ["answer"]}
                solution = result["content"] + "\n" + case["consumer"] + "\n"
                check_run(controller, extension, Path(directory) / "runs" / "engine-unnamed-lift" / "launch",
                          server, job, {TARGET: solution}, "verified", "verified", contract, args.export_recovery)
                job, solution = mutual_lifted_proofs(args.engine_contract)
                base = Path(directory) / "runs" / "engine-mutual-lifting" / "launch"
                check_run(controller, extension, base, server, job, {TARGET: solution},
                          "verified", "verified", contract, args.export_recovery)
                unfinished = engine_tool("theorem2sorry", {
                    "content": solution, "names": ["Evidence.right.answer"],
                })
                # A selected check skips the other lemmas' proofs. Audit the full document,
                # then compare the verdicts for the declarations the Harness will verify.
                checked = engine_tool("check", {"content": unfinished["content"]})
                assert set(checked["failed_declarations"]) & set(job["theorems"]) == {"Evidence.right"}, checked
                check_sorry_rejection(controller, base, unfinished["content"], "Evidence.right")
            primary, helper = "Demo/Main.lean", "Demo/Basic.lean"
            basic = "theorem two_is_two : (2 : Nat) = 2 := rfl\n"
            original = "import Demo.Basic\n\ntheorem demo : (2 : Nat) = 2 := by sorry\n"
            project = {"workflow": "autoprove", "theorems": ["demo"], "spec": {"primary": primary,
                       "files": [{"path": helper, "content": basic.replace("rfl", "by sorry")}, {"path": primary, "content": original}]}}
            patch = "\r\n".join(["*** Begin Patch", "*** Update File: " + primary, "@@",
                                 "-theorem demo : (2 : Nat) = 2 := by sorry", "+theorem demo : (2 : Nat) = 2 := two_is_two",
                                 "*** Update File: " + helper, "@@", "-" + basic.strip().replace("rfl", "by sorry"),
                                 "+" + basic.strip(), "*** End Patch"])
            check_run(controller, extension, Path(directory) / "runs" / "multi-file" / "launch", server, project,
                      {primary: original.replace("by sorry", "two_is_two"), helper: basic}, "verified", "verified",
                      contract, args.export_recovery, compact=True, patch=patch)
            if args.engine_contract:
                case, result = engine_result(args.engine_contract, "lift a copied tactic that reads an otherwise unused local")
                assert result["lemma_names"] == case["expected"]["lemma_names"], result
                lemma, = result["lemma_names"]
                dependency = result["content"]
                proof_line, = (line for line in dependency.splitlines() if line.strip() == "exact True.intro")
                stub_line = proof_line.removesuffix("exact True.intro") + "sorry"
                challenge = "theorem demo : True := by sorry"
                solution = f"theorem demo : True := {lemma} 5"
                header = "import Demo.Basic\n\n"
                project = {"workflow": "autoprove", "theorems": ["demo"], "spec": {"primary": primary, "files": [
                    {"path": helper, "content": dependency.replace(proof_line, stub_line, 1)},
                    {"path": primary, "content": header + challenge + "\n"}]}}
                patch = "\n".join(["*** Begin Patch", "*** Update File: " + primary, "@@", "-" + challenge,
                                   "+" + solution, "*** Update File: " + helper, "@@", "-" + stub_line,
                                   "+" + proof_line, "*** End Patch"])
                check_run(controller, extension, Path(directory) / "runs" / "engine-lifted-project" / "launch",
                          server, project, {primary: header + solution + "\n", helper: dependency},
                          "verified", "verified", contract, args.export_recovery, patch=patch)
                job, solution = extracted_proof_project(args.engine_contract)
                base = Path(directory) / "runs" / "engine-extracted-project" / "launch"
                check_run(controller, extension, base, server, job, solution,
                          "verified", "verified", contract, args.export_recovery)
        finally:
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    main()
