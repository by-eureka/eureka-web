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
