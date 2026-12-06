"""Worker and workbench contracts with repository and database writes observed at their boundaries."""
import unittest
from unittest.mock import Mock, patch

import project_git as pg


PID = "00000000-0000-4000-8000-000000000001"
RID = "00000000-0000-4000-8000-000000000002"
ROOT = "00000000-0000-4000-8000-000000000003"
BASE, HEAD, CANDIDATE, MERGED = (c * 40 for c in "abcd")
USER = {"id": "author", "email": "author@example.test"}
PROJECT = {"id": PID, "name": "Number theory"}
MODULES = [{"path": "Main.lean", "content": "import Mathlib\nimport Helper\nexample : True := trivial"},
           {"path": "Helper.lean", "content": "theorem helper : True := trivial"}]


class Submission(unittest.TestCase):
    def setUp(self):
        self.approved = self.enterContext(patch.object(pg.tapis_auth, "may_prove", return_value=True))
        self.rev = self.enterContext(patch.object(pg, "rev", return_value=HEAD))
        self.modules = self.enterContext(patch.object(pg, "lean_files", return_value=MODULES))
        self.event = self.enterContext(patch.object(pg, "event"))
        self.rows = []
        self.parent = []
        self.store = self.enterContext(patch.object(pg, "rest", side_effect=self.database))

    def database(self, path, method="GET", body=None, prefer=None):
        if method == "GET":
            return self.parent
        self.rows.append((path, method, body))
        return [{"id": RID if path == "project_requests" else "job", **body}]

    def submit(self, **body):
        return pg.ask(PID, PROJECT, USER, {"workflow": "autoprove", **body})

    def test_follow_up_uses_the_thread_tip_and_keeps_its_original_review_base(self):
        self.parent = [{"id": RID, "parent_id": ROOT, "branch": "eureka/parent", "base_commit": BASE}]
        self.rev.side_effect = [HEAD, CANDIDATE]
        row = self.submit(workflow="disprove", parent_id=RID, theorems=["claim", "invalid name", None],
                          scope={"kind": "declaration", "name": "claim", "path": "Main.lean"}, prompt=" try decide ")
        request, job, link = (entry[2] for entry in self.rows)
        self.assertEqual((request["parent_id"], request["base_commit"], request["status"]), (ROOT, BASE, "queued"))
        self.assertEqual((job["theorems"], job["project_id"], job["request_id"]), (["claim"], PID, RID))
        spec = job["spec"]
        self.assertEqual((spec["commit"], spec["branch"], spec["primary"], spec["refute"]),
                         (CANDIDATE, "eureka/parent", "Main.lean", "claim"))
        self.assertIn("declaration `claim`", spec["prompt"])
        self.assertTrue(spec["prompt"].endswith("try decide"))
        self.assertEqual(link, {"job_id": row["job_id"], "branch": row["branch"]})
        self.event.assert_called_once()

    def test_formalization_with_a_single_saved_cursor_uses_that_line_for_the_job(self):
        source = {"path": "sources/paper.md", "quote": "All squares are nonnegative"}
        self.submit(workflow="formalize", scope={"kind": "selection", "path": "Main.lean",
                    "from_line": 7, "to_line": None, "source": source})
        prompt = self.rows[1][2]["spec"]["prompt"]
        self.assertIn("line 7 (1-based) of Main.lean.", prompt)
        self.assertIn(source["quote"], prompt)

    def test_passage_offsets_use_browser_utf16_units_on_the_selected_commit(self):
        paper = "🧮\r\n  Lemma 1.  "
        with patch.object(pg, "read", return_value=paper) as read:
            self.submit(workflow="formalize", scope={"source": {
                "path": "sources/paper.tex", "start": 4, "end": 16, "quote": "Lemma 1."}})
        read.assert_called_once_with(PID, "sources/paper.tex", HEAD)
        self.assertIn("Lemma 1.", self.rows[1][2]["spec"]["prompt"])

    def test_an_invalid_or_obsolete_passage_is_refused_before_creating_a_request_or_job(self):
        source = {"path": "sources/paper.tex", "start": 0, "end": 2, "quote": "🧮"}
        for contents, changes, status in [
            ("🧮 changed", {"start": True}, 400), ("🧮 changed", {"end": None}, 400),
            ("🧮 changed", {"start": -1}, 400), ("🧮 changed", {"end": 0}, 400),
            ("🧮 changed", {"path": "Main.lean"}, 400), ("🧮 changed", {"quote": None}, 400),
            ("🧮", {"end": 3}, 409), (None, {}, 409), ("abc", {}, 409),
            ("🧮 changed", {"start": 1}, 409),
        ]:
            with self.subTest(contents=contents, changes=changes), patch.object(pg, "read", return_value=contents):
                with self.assertRaises(pg.Refused) as caught:
                    self.submit(workflow="formalize", scope={"source": {**source, **changes}})
                self.assertEqual(caught.exception.status, status)
                self.assertEqual(self.rows, [])

    def test_new_draft_accepts_a_source_only_project_and_delivers_the_passage(self):
        self.modules.return_value = []
        self.submit(workflow="formalize", scope={"kind": "selection", "path": "sources/paper.md",
                    "from_line": 3, "to_line": 6, "quote": "highlight", "source": {"path": "sources/paper.md",
                    "label": "Lemma 1", "quote": "For all n"}})
        spec = self.rows[1][2]["spec"]
        self.assertIsNone(spec["primary"])
        self.assertEqual((spec["source"], spec["branch"]), ("sources/paper.md", "eureka/" + RID[:13]))
        for phrase in ["lines 3-6 (1-based)", "highlight", "Put what you draft", "(Lemma 1)", "For all n"]:
            self.assertIn(phrase, spec["prompt"])

    def test_refused_or_unworkable_submissions_leave_the_queue_empty(self):
        self.approved.return_value = False
        with self.assertRaises(pg.Refused) as denied:
            self.submit()
        self.assertEqual(denied.exception.status, 403)
        self.approved.return_value = True
        for kwargs in [{"workflow": "unknown"}, {"parent_id": "missing"}, {"parent_id": RID}]:
            with self.subTest(kwargs=kwargs), self.assertRaises(pg.Refused):
                self.submit(**kwargs)
        self.rev.return_value = None
        with self.assertRaisesRegex(pg.Refused, "no files"):
            self.submit()
        self.rev.return_value = HEAD
        self.modules.return_value = []
        with self.assertRaisesRegex(pg.Refused, "no Lean file"):
            self.submit()
        self.assertEqual(self.rows, [])
        self.event.assert_not_called()

    def test_preflight_explains_missing_modules_and_supplies_usable_replacement_names(self):
        for name in ["12 demo.lean", "_notes/5 lemmas.lean", ".lean"]:
            self.assertRegex(pg.module_name_for(name), pg.harness_jobs.PATH)
        with patch.object(pg, "read", return_value=None):
            self.assertIsNone(pg.preflight(PID, HEAD, [], "deleted.lean"))
        with patch.object(pg, "read", return_value="theorem a : True := trivial"):
            self.assertIn("reserved", pg.preflight(PID, HEAD, [], "Proofs/Core.lean"))
            self.assertIn("Rename it to Bad_file.lean", pg.preflight(PID, HEAD, [], "Bad file.lean"))
        source = [{"path": "Main.lean", "content": "-- notes\n\nmodule\npublic import Mathlib\nimport Missing.A\nimport Missing.B\nexample := 1"}]
        problem = pg.preflight(PID, HEAD, source, "Main.lean")
        self.assertIn("Missing.A, Missing.B", problem)
        self.assertIn("Missing/A.lean", problem)
        with self.assertRaisesRegex(pg.Refused, "Missing.A"):
            self.modules.return_value = source
            self.submit(scope={"kind": "file", "path": "Main.lean"})
        self.assertEqual(self.rows, [])


class ProjectReview(unittest.TestCase):
    def test_lookup_scopes_the_request_to_its_project_and_preserves_binary_changes(self):
        row = {"id": RID, "base_commit": BASE, "result_commit": CANDIDATE}
        binary = {"path": "paper.pdf", "binary": True, "before": None, "after": None}
        edits = [binary, {"path": "Main.lean", "before": "original", "after": "candidate"}]
        with patch.object(pg, "rest", side_effect=[[], [row]]) as database, patch.object(pg, "rev", return_value=HEAD), \
             patch.object(pg, "diff", return_value=edits), patch.object(pg, "read", return_value="newer") as read:
            for request_id in ("invalid", RID):
                with self.assertRaises(pg.Refused) as error:
                    pg.request_row(PID, request_id)
                self.assertEqual(error.exception.status, 404)
            result = pg.suggestion(PID, RID)
            self.assertEqual(database.call_count, 2)
            self.assertIn(f"id=eq.{RID}&project_id=eq.{PID}", database.call_args.args[0])
            self.assertEqual(result, {"request": row, "head": HEAD, "files": [binary,
                {"path": "Main.lean", "base": "original", "before": "newer", "after": "candidate", "moved": True}]})
            read.assert_called_once_with(PID, "Main.lean", HEAD)

    def test_file_and_selection_prompts_preserve_the_location_for_an_existing_proof(self):
        prompt = "Check the induction."
        selection = pg.compose_prompt("prove", {"kind": "selection", "path": "Main.lean", "from_line": 4}, prompt)
        self.assertIn("line 4 (1-based) of Main.lean", selection)
        self.assertNotIn("Put what you draft", selection)
        self.assertIn(prompt, selection)
        file_prompt = pg.compose_prompt("prove", {"kind": "file", "path": "Main.lean"}, prompt)
        self.assertIn("the file Main.lean", file_prompt)
        self.assertIn(prompt, file_prompt)
        self.assertIsNone(pg.preflight(PID, BASE, [{"path": "Main.lean", "content": "import Mathlib"}], "Main.lean"))


class Delivery(unittest.TestCase):
    def setUp(self):
        self.job = {"id": "job", "workflow": "autoprove", "request_id": RID,
                    "spec": {"project": PID, "commit": BASE, "branch": "eureka/work"}}
        self.store = self.enterContext(patch.object(pg, "rest"))
        self.commit = self.enterContext(patch.object(pg, "commit", return_value=(CANDIDATE, True)))
        self.delta = self.enterContext(patch.object(pg, "diff", return_value=[{"path": "Main.lean"}]))
        self.auto = self.enterContext(patch.object(pg, "auto_accept"))

    def test_result_states_distinguish_a_report_from_unfinished_or_verified_changes(self):
        for status, changed, report, expected in [
            ("verified", True, None, "suggested"), ("failed", True, "partial", "suggested"),
            ("reported", True, "notes", "suggested"), ("failed", False, "diagnostics", "failed"),
            ("reported", False, "notes", "reported"), ("verified", False, None, "failed"),
            ("cancelled", False, None, "cancelled"),
        ]:
            with self.subTest(status=status, changed=changed):
                self.store.reset_mock(); self.auto.reset_mock(); self.commit.reset_mock()
                self.delta.return_value = [{"path": "Main.lean"}] if changed else []
                files = [{"path": "Main.lean", "content": "theorem a : True := trivial"}] if changed else []
                pg.job_done(self.job, status, files, report)
                path, method, update = self.store.call_args.args
                self.assertEqual((path, method), (f"project_requests?id=eq.{RID}", "PATCH"))
                self.assertEqual((update["status"], update["verified"], update["report"]),
                                 (expected, status == "verified", report))
                self.assertEqual(update.get("result_commit"), CANDIDATE if changed else None)
                self.assertEqual(self.auto.called, status == "verified" and changed)
                if changed:
                    self.assertEqual(self.commit.call_args.kwargs, {"branch": "eureka/work", "parent": BASE})
                else:
                    self.commit.assert_not_called()

    def test_a_failing_optional_hook_does_not_hide_the_result_from_other_consumers(self):
        first, second = Mock(side_effect=OSError("integration offline")), Mock()
        self.auto.side_effect = OSError("project settings offline")
        with patch.object(pg, "after_request", [first, second]), patch("builtins.print"):
            pg.job_done({"workflow": "prove", "project_id": PID, "request_id": RID},
                        "verified", [{"path": "Main.lean", "content": "proof"}], "x" * 61000)
        self.assertEqual(len(self.store.call_args.args[2]["report"]), 60000)
        self.assertEqual(self.commit.call_args.kwargs["branch"], "eureka/" + RID[:13])
        second.assert_called_once_with(PID, RID, CANDIDATE)
        self.store.reset_mock()
        for job in [{}, {"project_id": PID}, {"request_id": RID}]:
            pg.job_done(job, "verified", [], None)
        self.store.assert_not_called()


class Decisions(unittest.TestCase):
    def setUp(self):
        self.row = {"workflow": "autoprove", "verified": True, "status": "suggested", "result_commit": CANDIDATE,
                    "user_id": USER["id"], "author_email": USER["email"], "base_commit": BASE, "job_id": "job"}
        self.request = self.enterContext(patch.object(pg, "request_row", return_value=self.row))
        self.project = self.enterContext(patch.object(pg, "project", return_value={"auto_accept": True}))
        self.rev = self.enterContext(patch.object(pg, "rev", return_value=HEAD))
        self.diff = self.enterContext(patch.object(pg, "diff", return_value=[]))
        self.read = self.enterContext(patch.object(pg, "read", return_value="proof"))
        self.commit = self.enterContext(patch.object(pg, "commit", return_value=(MERGED, True)))
        self.moved = self.enterContext(patch.object(pg, "moved"))
        self.store = self.enterContext(patch.object(pg, "rest"))
        self.event = self.enterContext(patch.object(pg, "event"))

    def automatic(self, workflow="autoprove"):
        return pg.auto_accept(PID, RID, {"workflow": workflow}, {"commit": BASE}, CANDIDATE, ["Main.lean"])

    def test_automatic_acceptance_requires_opt_in_proof_work_and_no_overlap(self):
        self.project.return_value = {}
        self.assertFalse(self.automatic())
        self.project.return_value = {"auto_accept": True}
        for workflow in ["draft", "formalize", "disprove", "review"]:
            self.assertFalse(self.automatic(workflow))
        self.request.assert_not_called()
        self.diff.return_value = [{"path": "Main.lean"}]
        self.assertFalse(self.automatic())
        self.commit.assert_not_called()
        self.event.assert_not_called()
        self.diff.return_value = [{"path": "Unrelated.lean"}]
        for workflow in ["autoprove", "prove", "golf"]:
            self.assertTrue(self.automatic(workflow))
            args, kwargs = self.commit.call_args
            self.assertEqual(args[1], [{"path": "Main.lean", "content": "proof"}])
            self.assertEqual(kwargs, {"extra_parent": CANDIDATE, "expected_head": HEAD})
            self.assertEqual(self.store.call_args.args[2]["accepted_commit"], MERGED)
            self.assertTrue(self.event.call_args.args[-1]["automatic"])
            self.moved.assert_called_with(PID, MERGED)

    def test_manual_acceptance_accounts_for_files_already_equal_and_preserves_the_verified_parent(self):
        self.diff.return_value = [{"path": "A.lean", "after": "proof"}, {"path": "B.lean", "after": None}]
        out = pg.resolve(PID, USER, RID, "accept", {"base": HEAD, "files": {"B.lean": None}, "whole": True})
        self.assertEqual(out, {"status": "accepted", "head": MERGED})
        self.read.assert_called_once_with(PID, "A.lean", HEAD)
        self.assertEqual(self.commit.call_args.args[1], [{"path": "B.lean", "delete": True}])
        self.assertEqual(self.commit.call_args.kwargs, {"extra_parent": CANDIDATE, "expected_head": HEAD})
        self.assertTrue(self.event.call_args.args[-1]["verified"])

    def test_accepting_an_already_saved_partial_edit_records_the_decision_without_moving_main(self):
        self.commit.return_value = (HEAD, False)
        result = pg.resolve(PID, USER, RID, "accept", {"base": HEAD, "files": {"Main.lean": "already saved"}})
        self.assertEqual(result, {"status": "accepted", "head": HEAD})
        self.moved.assert_not_called()
        self.assertEqual(self.store.call_args.args[2]["accepted_commit"], HEAD)
        self.assertFalse(self.event.call_args.args[-1]["verified"])

    def test_binary_or_missing_results_cannot_be_recorded_as_a_whole_verified_review(self):
        self.diff.return_value = [{"path": "Main.lean", "after": "proof"},
                                  {"path": "diagram.pdf", "binary": True, "after": None}]
        self.assertFalse(pg.matches_suggestion(PID, self.row, HEAD, {"Main.lean": "proof"}))
        self.row["result_commit"] = None
        self.assertFalse(pg.matches_suggestion(PID, self.row, HEAD, {"Main.lean": "proof"}))
        self.assertEqual(self.diff.call_count, 1)

    def test_partial_content_is_kept_without_claiming_kernel_verification(self):
        self.diff.return_value = [{"path": "Main.lean", "after": "proof"}]
        for contents in [{"Main.lean": "edited proof"}, {"Additional.lean": "note"}]:
            with self.subTest(contents=contents):
                pg.resolve(PID, USER, RID, "accept", {"base": HEAD, "files": contents, "whole": True})
                self.assertIsNone(self.commit.call_args.kwargs["extra_parent"])
                self.assertIn("(in part)", self.commit.call_args.args[2])
                self.assertFalse(self.event.call_args.args[-1]["verified"])
        with self.assertRaisesRegex(pg.Refused, "nothing was accepted"):
            pg.resolve(PID, USER, RID, "accept", {"files": {}})

    def test_cancellation_only_reaches_active_jobs_and_rejection_records_the_reviewer(self):
        for status in ["queued", "running", "reported", "failed", "accepted"]:
            self.store.reset_mock()
            self.row["status"] = status
            self.assertEqual(pg.resolve(PID, USER, RID, "cancel", {}), {"status": status})
            self.assertEqual(self.store.called, status in ("queued", "running"))
            if self.store.called:
                self.assertEqual(self.store.call_args.args[:2], ("jobs?id=eq.job", "PATCH"))
                self.assertIn("cancel_requested_at", self.store.call_args.args[2])
        self.row["status"] = "suggested"
        self.assertEqual(pg.resolve(PID, USER, RID, "reject", {}), {"status": "rejected"})
        self.assertEqual(self.store.call_args.args[2]["resolved_by"], USER["id"])
        self.commit.assert_not_called()
