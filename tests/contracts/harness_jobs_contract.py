"""Run with a harness checkout path. Add --check-lean to compile both input modules with its toolchain."""
import json
import os
import subprocess
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import harness_jobs as jobs
import worker


class HarnessJobContract(unittest.TestCase):
    def test_partial_tool_trace_keeps_explicit_turns(self):
        fixture = HARNESS / "harness/contracts/v1/tool-turns.jsonl"
        if not fixture.is_file():
            self.skipTest("the pinned controller predates explicit tool turns")
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "trace.jsonl"
            path.write_bytes(fixture.read_bytes())
            state = worker.read_trace(path, worker.new_trace_state({}))
        self.assertEqual([(row["event"], row["turn"], row["data"]["call_id"]) for row in state["pending"]],
                         [("tool_start", 1, "read"), ("tool", 1, "read"),
                          ("tool_start", 2, "done"), ("tool", 2, "done")])

    def test_retried_provider_capture_displays_only_the_second_answer(self):
        capture = (HARNESS / "harness/contracts/v1/retried-stream.jsonl").read_bytes()
        with tempfile.TemporaryDirectory() as root:
            (Path(root) / "stream-0001.jsonl").write_bytes(capture)
            activity = worker.stream_activity({"artifacts": root, "request_number": 1, "turns": 1})
        self.assertEqual(activity, {"stream_turn": 1, "stream_bytes": len(capture),
                                    "thinking": "Use λ.", "streaming": "answer"})

    def test_trace_replays_the_verified_multi_file_patch(self):
        fixture = json.loads((HARNESS / "harness/contracts/v1/patch-trace.json").read_text())
        self.assertEqual(fixture["version"], 1)
        tool = {"attempt": "lead", "ts_ms": 1000, "name": "apply_patch", "arguments": json.dumps(fixture["arguments"])}
        events = [dict(tool, event="tool_start"), dict(tool, event="tool", error=True),
                  dict(tool, event="tool", error=False)]
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "trace.jsonl"
            path.write_text("".join(json.dumps(e) + "\n" for e in events))
            state = worker.read_trace(path, worker.new_trace_state(fixture["before"]))
        started, failed, applied = [row["data"] for row in state["pending"]]
        for row in (started, failed, applied):
            self.assertEqual(row["summary"], fixture["summary"])
        for row in (started, failed):
            self.assertNotIn("changed", row)
        self.assertEqual({f["path"]: f["content"] for f in applied["changed"]}, fixture["after"])

    def test_browser_project_inputs_build_the_pinned_harness_template(self):
        fixture = json.loads(Path(__file__).with_name("proof-input.json").read_text())
        self.assertEqual(fixture["limits"], {"file": jobs.MAX_FILE, "project": jobs.MAX_PROJECT,
                                             "prompt": jobs.MAX_PROMPT, "paper": jobs.MAX_PAPER})
        files = []
        names = []
        for entry in fixture["project"]:
            self.assertEqual(jobs.declared_theorems(entry["content"]), entry["names"])
            files.append({"path": entry["path"], "content": entry["content"]})
            names.extend(entry["names"])
        job = {"workflow": "autoprove", "theorems": names, "spec": {"files": files}}
        with tempfile.TemporaryDirectory() as root:
            template = Path(root) / "problem"
            built = jobs.build(job, template, HARNESS)
            self.assertEqual(built["files"], [f["path"] for f in files])
            self.assertEqual(json.loads((template / "config.json").read_text())["theorem_names"], names)
            for f in files:
                self.assertEqual((template / f["path"]).read_text(), f["content"])
                self.assertIn("import " + jobs.module(f["path"]), (template / "Proofs/Challenge.lean").read_text())

            if CHECK_LEAN:
                # Solve the fixture's holes and ask the real compiler for each name the portal submits.
                env = {**os.environ, "LEAN_PATH": str(template)}
                for f in files:
                    path = template / f["path"]
                    path.write_text(f["content"].replace("by sorry", "by trivial"))
                    compiled = subprocess.run(["lean", "-DwarningAsError=true", "-o", str(path.with_suffix(".olean")), f["path"]],
                                              cwd=template, env=env, capture_output=True, text=True)
                    self.assertEqual(compiled.returncode, 0, compiled.stdout + compiled.stderr)
                challenge = (template / "Proofs/Challenge.lean").read_text()
                checked = subprocess.run(["lean", "--stdin"], input=challenge + "\n".join("#check @" + n for n in names),
                                         cwd=template, env=env, capture_output=True, text=True)
                self.assertEqual(checked.returncode, 0, checked.stdout + checked.stderr)

        full = [{"path": f"M{i}.lean", "content": "𝔸" * jobs.MAX_FILE}
                for i in range(jobs.MAX_PROJECT // jobs.MAX_FILE)]
        self.assertEqual(jobs.project_files({"spec": {"files": full}}), full)
        with self.assertRaisesRegex(jobs.JobError, "in all"):
            jobs.project_files({"spec": {"files": full + [{"path": "Extra.lean", "content": "x"}]}})

    def test_workflows_build_the_matching_template_and_cli_arguments(self):
        data = json.loads((HARNESS / "harness/contracts/v1/workflows.json").read_text())
        self.assertEqual(data["version"], 1)
        self.assertEqual(set(data["workflows"]), jobs.WORKFLOWS)
        for name, entry in data["workflows"].items():
            with self.subTest(workflow=name), tempfile.TemporaryDirectory() as target:
                source = "inspect" if name in jobs.INSPECT else "draft" if name in jobs.DRAFT else "proof"
                self.assertEqual(entry["source"], source)
                self.assertEqual("reported" in entry["outcomes"], name in jobs.REPORTS)
                self.assertEqual("verified" in entry["outcomes"], name in jobs.PROVE | jobs.IMPROVE)
                proof = "by sorry" if name in jobs.PROVE else "by rfl"
                text = f"theorem example_job : 1 = 1 := {proof}\n"
                job = {"workflow": name, "lean": text, "theorems": ["example_job"],
                       "spec": {"prompt": "Explain this equality."}}
                template = Path(target) / "problem"
                result = jobs.build(job, template, HARNESS)
                self.assertEqual(result["args"][:2], ["--workflow", name])
                if name == "disprove":
                    self.assertEqual(result["args"][2:4], ["--refute", "example_job"])
                self.assertEqual((template / "lean-toolchain").read_bytes(),
                                 (HARNESS / "examples/simple/lean-toolchain").read_bytes())
                self.assertEqual((template / result["files"][0]).read_text(), text)
                if source == "proof":
                    self.assertEqual((template / "Proofs/Challenge.lean").read_text(), text)


if __name__ == "__main__":
    CHECK_LEAN = "--check-lean" in sys.argv
    if CHECK_LEAN:
        sys.argv.remove("--check-lean")
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    HARNESS = Path(sys.argv.pop()).resolve()
    unittest.main()
