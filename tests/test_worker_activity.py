"""Read a live attempt through the same trace and progress calls as the job worker."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import worker


class WorkerActivity(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.trace = self.root / "trace.jsonl"
        self.state = worker.new_trace_state()
        self.event("attempt_start", role="lead", artifacts=str(self.root))

    def event(self, kind, **fields):
        with self.trace.open("a") as f:
            print(json.dumps({"event": kind, "attempt": "lead", "ts_ms": 1000, **fields}), file=f)
        worker.read_trace(self.trace, self.state)

    def row(self):
        return worker.progress_record(self.state, None)["agents"][0]

    def stream(self, number, data):
        path = self.root / f"stream-{number:04}.jsonl"
        with path.open("a") as f:
            print(json.dumps({"try": 1, "data": json.dumps(data)}), file=f)
        return path

    def test_refutation_loads_the_generated_source_after_the_harness_starts(self):
        out = self.root / "run"
        submitted = "Proofs/Solution.lean"
        refutation = "Proofs/EurekaRefutationSolution.lean"
        original = self.root / "problem" / submitted
        original.parent.mkdir(parents=True)
        original.write_text("theorem claim : False := sorry\n")
        meta = self.root / "meta.json"
        meta.write_text(json.dumps({"workflow": "autoprove", "files": [submitted]}))
        self.assertEqual(worker.sources_of(self.root), {submitted: original.read_text()})
        meta.write_text("[]")
        self.assertEqual(worker.sources_of(self.root), {})
        meta.write_text(json.dumps({"workflow": "disprove", "files": [submitted]}))
        state = worker.new_trace_state(worker.sources_of(self.root))
        self.assertEqual(state["tracker"].sources, {})
        worker.read_run_trace(out, state)

        project = out / "store/pool-test/source"
        file = project / refutation
        file.parent.mkdir(parents=True)
        file.write_text("theorem refutation : ¬False := sorry\n")
        self.assertEqual(worker.sources_of(self.root), {})
        manifest = project / "proof-files.json"
        manifest.write_text("[]")
        self.assertEqual(worker.sources_of(self.root), {})
        manifest.write_text(json.dumps([refutation]))

        proof = file.read_text().replace("sorry", "id")
        events = [
            {"event": "attempt_start", "attempt": "lead", "ts_ms": 1000},
            {"event": "tool", "attempt": "lead", "ts_ms": 2000, "name": "write_file", "error": False,
             "arguments": json.dumps({"path": refutation, "content": proof})},
        ]
        (out / "trace.jsonl").write_text("".join(json.dumps(event) + "\n" for event in events))
        worker.read_run_trace(out, state)
        self.assertEqual(state["tracker"].sources, {refutation: file.read_text()})
        self.assertEqual(state["tracker"].files("lead"), {refutation: proof})
        self.assertEqual(state["pending"][-1]["data"]["changed"][0]["content"], proof)
        worker.read_run_trace(out, state)
        self.assertEqual(state["tracker"].files("lead"), {refutation: proof})

    def test_preview_resumes_on_the_new_provider_try_and_waits_for_its_own_text(self):
        self.event("model_start", turn=1)
        self.event("request_start")  # Older traces omitted the try number.
        capture = self.stream(1, {"type": "response.reasoning_text.delta", "delta": "Old answer"})
        self.assertEqual(self.row()["thinking"], "Old answer")
        self.event("request_retry", **{"try": 1})
        self.assertNotIn("thinking", self.row())
        self.event("request_start", **{"try": 2})
        self.assertEqual(self.row()["phase"], "thinking")
        self.assertNotIn("thinking", self.row())  # Capture writer has not recorded try 2 yet.
        with capture.open("a") as stream:
            print(json.dumps({"event": "request", "try": 2, "body": {}}), file=stream)
            print(json.dumps({"try": 2, "data": {"type": "response.output_text.delta", "delta": "New"}}), file=stream)
        row = self.row()
        self.assertEqual((row["stream_turn"], row["streaming"], row["thinking"]), (1, "answer", "New"))
        with capture.open("a") as stream:
            print(json.dumps({"event": "request", "try": 3}), file=stream)
        # The capture can also arrive before its corresponding trace notification.
        self.assertNotIn("thinking", self.row())
        self.assertNotIn("streaming", self.row())
        self.event("compaction_start", number=1)
        self.event("request_retry", **{"try": 1})
        self.event("request_start", **{"try": 2})
        self.assertEqual(self.row()["phase"], "compacting")
        self.assertNotIn("thinking", self.row())
        self.event("model_start", turn=1, request_number=2)
        self.stream(2, {"type": "response.output_text.delta", "delta": "After compaction"})
        self.assertEqual(self.row()["thinking"], "After compaction")

    def test_compaction_selects_request_artifacts_without_changing_the_displayed_proof_turn(self):
        self.stream(1, {"type": "response.output_text.delta", "delta": "Previous answer"})
        self.event("model_start", turn=2, request_number=3)
        self.assertNotIn("thinking", self.row())
        self.stream(3, {"type": "response.reasoning_summary_text.delta", "delta": "Check both terms"})
        row = self.row()
        self.assertEqual((row["turns"], row["stream_turn"], row["thinking"], row["streaming"]),
                         (2, 2, "Check both terms", "reasoning"))
        for n in (2, 3):
            (self.root / f"response-{n:04}.json").write_text(json.dumps({"items": [
                {"type": "reasoning", "summary": [{"text": f"Request {n}"}], "encrypted_content": "unused"}]}))
        self.event("model", turn=2, request_number=3)
        self.assertEqual(self.state["pending"][-1]["data"]["reasoning"], "Request 3")
        self.assertNotIn("thinking", self.row())
        self.event("tool", name="lean_check", turn=2)
        self.assertNotIn("stream_bytes", self.row())

    def test_older_traces_use_the_artifact_filename_then_the_turn_number(self):
        self.stream(5, {"type": "response.output_text.delta", "delta": "By induction"})
        self.event("model_start", turn=2, request=str(self.root / "request-0005.json"))
        self.assertEqual(self.row()["thinking"], "By induction")
        response = {"items": [None, {"type": "reasoning", "content": [{"text": "A"}, None],
                     "summary": [{"text": "B"}, {"text": 3}]}, {"type": "message"}]}
        (self.root / "response-0005.json").write_text(json.dumps(response))
        self.event("model", turn=2, response=str(self.root / "response-0005.json"))
        self.assertEqual(self.state["pending"][-1]["data"]["reasoning"], "A\nB")
        self.event("model_start", turn=1)
        self.stream(1, {"type": "response.function_call_arguments.delta", "delta": "unshown"})
        self.assertEqual(self.row()["streaming"], "tool call")
        self.assertNotIn("thinking", self.row())

    def test_partial_or_malformed_stream_records_leave_the_newest_text_visible(self):
        self.event("model_start", turn=1)
        path = self.stream(1, {"type": "response.output_text.delta", "delta": "x" * 80000})
        self.stream(1, {"type": "response.output_text.delta", "delta": "λ" * 1700})
        for data in (None, "unexpected", 1, {"type": 2}, {"type": "response.output_text.delta", "delta": []}):
            self.stream(1, data)
        with path.open("ab") as f:
            f.write(b'null\n{"data":null}\n')
            f.write(b'{"try":1,"data":')
        row = self.row()
        self.assertEqual(row["thinking"], "λ" * 1500)
        self.assertEqual(row["stream_bytes"], path.stat().st_size)
        self.assertEqual(row["streaming"], "answer")

    def test_incomplete_response_and_missing_artifacts_leave_history_readable(self):
        self.assertIsNone(worker.turn_reasoning({}, 0))
        self.assertEqual(worker.stream_activity({}), {})
        self.event("model_start", turn=1)
        self.assertNotIn("stream_bytes", self.row())
        for response in ("{", "null", '{"items": 3}', '{"items": [{"type":"reasoning","summary":null}]}'):
            (self.root / "response-0001.json").write_text(response)
            self.event("model", turn=1)
            self.assertNotIn("reasoning", self.state["pending"][-1]["data"])
        with patch.object(Path, "open", side_effect=OSError("gone")):
            self.assertEqual(worker.stream_activity({"artifacts": str(self.root), "request_number": 1, "turns": 1}), {})

    def test_pod_progress_retains_the_last_complete_startup_record_until_runtime_is_ready(self):
        pod = self.root / "tapis"
        pod.mkdir()
        self.assertNotIn("pod", self.row())
        (pod / "pod.json").write_text('{"id":"proof-pod"}')
        steps = pod / "startup.jsonl"
        steps.write_text(json.dumps({"status": "STARTING", "phase": "pull", "message": "fetching"}) + '\n{"partial":')
        row = self.row()
        self.assertEqual((row["pod"], row["pod_status"]), ("proof-pod", "STARTING · pull · fetching"))
        (pod / "runtime.json").write_text("{")
        self.assertEqual(self.row()["pod_status"], row["pod_status"])
        (pod / "runtime.json").write_text('{"ready_seconds":3}')
        row = self.row()
        self.assertEqual(row["pod_ready_s"], 3)
        self.assertNotIn("pod_status", row)

    def test_trace_reader_resumes_after_invalid_records_and_waits_for_a_complete_line(self):
        with self.trace.open("ab") as trace:
            trace.write(b'bad json\nnull\n[]\n{}\n{"event":[]}\n{"event":"request_retry"')
        worker.read_trace(self.trace, self.state)
        self.assertEqual(self.row()["phase"], "starting sandbox")
        self.assertEqual([row["seq"] for row in self.state["pending"]], [1])
        with self.trace.open("ab") as trace:
            trace.write(b',"attempt":"lead","ts_ms":2000}\n')
        worker.read_trace(self.trace, self.state)
        worker.read_trace(self.trace, self.state)
        self.assertEqual(self.row()["phase"], "retrying")
        self.assertEqual([row["seq"] for row in self.state["pending"]], [1, 7])

    def test_live_history_shows_compaction_verification_and_handoff(self):
        for event, phase in (("compaction_start", "compacting"), ("verification_start", "verifying"),
                             ("agent_error", "error"), ("finish", "handed back"),
                             ("finish_report", "reported")):
            self.event(event)
            self.assertEqual(self.row()["phase"], phase)
        self.assertEqual([r["event"] for r in self.state["pending"]][-2:], ["finish", "finish_report"])

    def test_saved_candidate_restores_each_proof_file_after_an_incomplete_edit_history(self):
        sources = {"A.lean": "old A", "B.lean": "old B"}
        self.state = worker.new_trace_state(sources)
        self.trace.unlink()
        self.event("attempt_start", attempt=worker.LEAD, role="lead")
        candidate = self.root / "candidate"
        candidate.mkdir()
        for name in sources:
            (candidate / name).write_text("saved " + name)
        self.event("attempt_end", attempt=worker.LEAD, status="verified", turns=4, candidate=str(candidate))
        progress = worker.progress_record(self.state, None)
        self.assertEqual([(f["path"], f["content"], f["changed"]) for f in progress["files"]],
                         [(name, "saved " + name, True) for name in sources])
        lead, = progress["agents"]
        self.assertEqual((lead["status"], lead["turns"]), ("verified", 4))

    def test_sync_without_a_diagnostic_count_never_records_a_clean_file(self):
        for output in ({}, {"error": "file unavailable"}, {"diagnostics": {"counts": {"warning": 2}}},
                       {"diagnostics": {"counts": {"error": False}}}, {"diagnostics": {"counts": {"error": -1}}}):
            with self.subTest(output=output):
                self.event("tool", name="lean_sync", arguments='{"path":"Main.lean"}', output=json.dumps(output))
                data = self.state["pending"][-1]["data"]
                self.assertNotIn("summary", data)
                self.assertEqual(json.loads(data["output"]), output)
        self.event("tool", name="lean_sync", arguments='{"path":"Main.lean"}',
                   output='{"diagnostics":{"counts":{"error":0,"warning":1,"total":1}}}')
        summary = self.state["pending"][-1]["data"]["summary"]
        self.assertEqual((summary["path"], summary["errors"], summary["warnings"]), ("Main.lean", 0, 1))

    def test_tool_summary_retains_patch_counts_and_unknown_tools_remain_readable(self):
        patch_text = "*** Begin Patch\n*** Update File: A.lean\n@@\n-old\n+new A\n+new B\n*** End Patch"
        for kind in ("tool_start", "tool"):
            self.event(kind, name="apply_patch", arguments=json.dumps({"patch": patch_text}))
            summary = self.state["pending"][-1]["data"]["summary"]
            self.assertEqual(summary, {"paths": ["A.lean"], "added": 2, "removed": 1})
        self.event("tool", name="search", output="Nat.add_zero")
        self.assertEqual(self.state["pending"][-1]["data"], {"name": "search", "output": "Nat.add_zero"})

    def test_pod_id_is_visible_before_startup_and_a_zero_second_ready_time_is_valid(self):
        pod = self.root / "tapis"
        pod.mkdir()
        for body in ('null', '{}', '[]'):
            (pod / "pod.json").write_text(body)
            self.assertNotIn("pod", self.row())
        (pod / "pod.json").write_text('{"id":"warm"}')
        self.assertEqual(self.row()["pod"], "warm")
        self.assertNotIn("pod_status", self.row())
        (pod / "startup.jsonl").write_text("null\n{}\n")
        self.assertNotIn("pod_status", self.row())
        (pod / "startup.jsonl").write_text('{"phase":"mount"}\nnull\n{}\n')
        (pod / "runtime.json").write_text('{}')
        self.assertEqual(self.row()["pod_status"], "mount")
        (pod / "runtime.json").write_text('{"ready_seconds":0}')
        self.assertEqual(self.row()["pod_ready_s"], 0)
