"""Unit tests for harness_jobs.py: job templates, results, patches, arXiv sources (no network,
no harness; the harness checkout's example template is faked).

    python3 -m unittest tests.test_harness_jobs -v
"""
import io
import json
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import harness_jobs as hj  # noqa: E402

SORRY = "import Mathlib\n\ntheorem t (n : ℕ) : n + 0 = n := by\n  sorry\n"
DONE = "import Mathlib\n\ntheorem t (n : ℕ) : n + 0 = n := by\n  simp\n"


class Templates(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.eureka = Path(self.dir.name) / "eureka"
        simple = self.eureka / "examples/simple"
        simple.mkdir(parents=True)
        (simple / "lakefile.toml").write_text('name = "beam_mathlib"\n\n[[lean_lib]]\nname = "Proofs"\n')
        (simple / "lake-manifest.json").write_text('{"packages": []}\n')
        (simple / "lean-toolchain").write_text("leanprover/lean4:v4.35.0\n")
        (simple / "Proofs.lean").write_text("-- root\n")
        (simple / "config.json").write_text(json.dumps({"challenge_module": "Proofs.Challenge", "solution_module": "Proofs.Solution",
                                                        "theorem_names": ["x"], "permitted_axioms": ["propext"]}))
        self.count = 0

    def build(self, **job):
        self.count += 1
        problem = Path(self.dir.name) / f"problem{self.count}"
        built = hj.build({"workflow": "autoprove", "theorems": [], **job}, problem, self.eureka,
                         fetch=lambda ident: (f"TeX of {ident}", "A Title"))
        return problem, built

    def test_one_file_to_prove(self):
        problem, built = self.build(lean=SORRY, theorems=["t"])
        self.assertEqual((problem / "Proofs/Challenge.lean").read_text(), SORRY)
        self.assertEqual((problem / "Proofs/Solution.lean").read_text(), SORRY)
        self.assertEqual(json.loads((problem / "config.json").read_text())["theorem_names"], ["t"])
        self.assertFalse((problem / "proof-files.json").exists())
        self.assertEqual(built["args"], ["--workflow", "autoprove"])
        self.assertEqual(built["files"], ["Proofs/Solution.lean"])

    def test_what_each_workflow_needs(self):
        for job, message in [
            (dict(lean=DONE, theorems=["t"]), "no sorry"),
            (dict(lean=SORRY), "name at least one theorem"),
            (dict(lean=SORRY, theorems=["bad name"]), "invalid theorem name"),
            (dict(workflow="golf", lean=SORRY, theorems=["t"]), "still has a sorry"),
            (dict(workflow="golf", lean=DONE), "must stay"),
            (dict(workflow="draft", lean="import Mathlib\n"), "describe what to formalize"),
            (dict(workflow="disprove", lean=SORRY, theorems=["t", "u"]), "one theorem to disprove"),
            (dict(workflow="nope", lean=SORRY), "unknown workflow"),
            (dict(lean=SORRY, theorems=["t"], spec={"paper": {"text": "x"}}), "paper is the informal source"),
        ]:
            with self.assertRaises(hj.JobError) as raised:
                self.build(**job)
            self.assertIn(message, str(raised.exception))

    def test_golf_keeps_the_statements_as_the_challenge(self):
        problem, built = self.build(workflow="golf", lean=DONE, theorems=["t"], spec={"prompt": "prefer term mode"})
        self.assertEqual((problem / "Proofs/Challenge.lean").read_text(), DONE)
        self.assertEqual(built["args"][:2], ["--workflow", "golf"])
        self.assertIn("prefer term mode", built["args"][3])
        self.assertTrue(built["args"][3].startswith("Run the golf workflow on Proofs/Solution.lean."))

    def test_disprove_names_the_theorem(self):
        _, built = self.build(workflow="disprove", lean=SORRY, theorems=["t"])
        self.assertEqual(built["args"], ["--workflow", "disprove", "--refute", "t"])

    def test_review_needs_no_theorem(self):
        problem, built = self.build(workflow="review", lean=DONE)
        self.assertEqual(json.loads((problem / "config.json").read_text())["theorem_names"], [hj.PLACEHOLDER])
        self.assertEqual(built["args"], ["--workflow", "review"])

    def test_draft_from_a_prompt_has_no_challenge(self):
        problem, built = self.build(workflow="draft", lean="import Mathlib\n", spec={"prompt": "Even plus even is even."})
        self.assertIn("no trusted challenge", (problem / "Proofs/Challenge.lean").read_text())
        self.assertEqual((problem / "Proofs/Solution.lean").read_text(), "import Mathlib\n")
        self.assertIn("The informal source:\nEven plus even is even.", built["args"][-1])

    def test_a_paper_from_arxiv_becomes_a_file_the_agent_reads(self):
        files = [{"path": "Paper/Definitions.lean", "content": "import Mathlib\n"},
                 {"path": "Paper/Main.lean", "content": "import Paper.Definitions\n"}]
        problem, built = self.build(workflow="autoformalize", lean="import Mathlib\n",
                                    spec={"files": files, "paper": {"arxiv": "https://arxiv.org/abs/2401.01234v2"}, "prompt": "Section 2 only."})
        self.assertEqual((problem / "Paper.txt").read_text(), "TeX of 2401.01234v2")
        self.assertEqual(built["paper"], "arXiv:2401.01234v2, “A Title”")
        prompt = built["args"][-1]
        self.assertIn("Paper.txt", prompt)
        self.assertIn("start_byte 0", prompt)
        self.assertIn("Section 2 only.", prompt)
        # When drafting, the last module is the primary (it imports the others).
        self.assertEqual(built["files"], ["Paper/Main.lean", "Paper/Definitions.lean"])
        self.assertEqual(json.loads((problem / "proof-files.json").read_text()), built["files"])
        self.assertIn('[[lean_lib]]\nname = "Paper"', (problem / "lakefile.toml").read_text())
        self.assertEqual((problem / "Proofs/Solution.lean").read_text(), "import Paper.Definitions\nimport Paper.Main\n")

    def test_a_project_of_several_files(self):
        files = [{"path": "Demo/Basic.lean", "content": "theorem a : True := trivial\n"},
                 {"path": "Demo/Main.lean", "content": "import Demo.Basic\ntheorem b : True := by sorry\n"},
                 {"path": "Util.lean", "content": "def u := 1\n"}]
        problem, built = self.build(lean="x", theorems=["a", "b"], spec={"files": files})
        self.assertEqual(built["files"], ["Demo/Main.lean", "Demo/Basic.lean", "Util.lean"])   # the file with the sorry first
        self.assertEqual((problem / "Proofs/Challenge.lean").read_text(), "import Demo.Basic\nimport Demo.Main\nimport Util\n")
        self.assertEqual((problem / "Proofs/Solution.lean").read_text(), (problem / "Proofs/Challenge.lean").read_text())
        self.assertEqual((problem / "Demo/Main.lean").read_text(), files[1]["content"])
        lake = (problem / "lakefile.toml").read_text()
        self.assertIn('defaultTargets = ["Proofs"]', lake)
        self.assertIn('name = "Demo"', lake)
        self.assertIn('name = "Util"', lake)
        self.assertEqual(built["sources"]["Util.lean"], "def u := 1\n")

    def test_project_paths_are_checked(self):
        for path, message in [("demo/my file.lean", "not a project file path"), ("../x.lean", "not a project file path"),
                              ("Proofs/A.lean", "reserved"), ("1st/A.lean", "not a project file path")]:
            with self.assertRaises(hj.JobError) as raised:
                self.build(lean="x", theorems=["a"], spec={"files": [{"path": path, "content": "theorem a : True := by sorry"}]})
            self.assertIn(message, str(raised.exception))
        with self.assertRaises(hj.JobError) as raised:
            self.build(lean="x", theorems=["a"], spec={"files": [{"path": "Ab.lean", "content": "sorry"}, {"path": "AB.lean", "content": ""}]})
        self.assertIn("two files", str(raised.exception))


class Results(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.out = Path(self.dir.name) / "run"
        self.pool = self.out / "store/pool-1"
        (self.pool / "source").mkdir(parents=True)

    def attempt(self, **result):
        arts = self.pool / "attempts/attempt-000001"
        arts.mkdir(parents=True, exist_ok=True)
        (arts / "result.json").write_text(json.dumps(result))
        return arts

    def test_verified_single_file(self):
        winner = self.pool / "results/task/winner/project/Proofs"
        winner.mkdir(parents=True)
        (winner / "Solution.lean").write_text(DONE)
        self.attempt(note="used simp")
        self.assertEqual(hj.collect(self.out, "VERIFIED x"), {"status": "verified", "report": "used simp",
                                                               "files": [{"path": "Proofs/Solution.lean", "content": DONE}]})

    def test_verified_project_reads_every_declared_file(self):
        (self.pool / "source/proof-files.json").write_text(json.dumps(["A/Main.lean", "A/Basic.lean"]))
        winner = self.pool / "results/task/winner/project/A"
        winner.mkdir(parents=True)
        (winner / "Main.lean").write_text("main")
        (winner / "Basic.lean").write_text("basic")
        result = hj.collect(self.out, "")
        self.assertEqual([f["path"] for f in result["files"]], ["A/Main.lean", "A/Basic.lean"])

    def test_missing_dependency_does_not_return_a_verified_project(self):
        (self.pool / "source/proof-files.json").write_text(json.dumps(["A/Main.lean", "A/Basic.lean"]))
        winner = self.pool / "results/task/winner/project/A"
        winner.mkdir(parents=True)
        (winner / "Main.lean").write_text("import A.Basic\n" + DONE)
        result = hj.collect(self.out, "")
        self.assertEqual((result["status"], result["files"]), ("none", []))
        self.assertIn("A/Basic.lean", result["report"])

    def test_winner_preserves_exact_source_up_to_the_delivery_limit(self):
        winner = self.pool / "results/task/winner/project/Proofs"
        winner.mkdir(parents=True)
        source = "α" * (hj.MAX_RESULT_FILE - 2) + "\r\n"
        (winner / "Solution.lean").write_bytes(source.encode("utf-8"))
        result = hj.collect(self.out, "")
        self.assertEqual(result["status"], "verified")
        self.assertTrue(result["files"][0]["content"] == source, "verified source changed on delivery")
        (winner / "Solution.lean").write_bytes((source + "x").encode("utf-8"))
        result = hj.collect(self.out, "")
        self.assertEqual((result["status"], result["files"]), ("none", []))
        self.assertIn("Proofs/Solution.lean", result["report"])
        self.assertIn(f"{hj.MAX_RESULT_FILE:,}", result["report"])

    def test_unreadable_winner_source_does_not_return_substituted_text(self):
        winner = self.pool / "results/task/winner/project/Proofs"
        winner.mkdir(parents=True)
        (winner / "Solution.lean").write_bytes(b"-- comment\xff\n")
        result = hj.collect(self.out, "")
        self.assertEqual((result["status"], result["files"]), ("none", []))
        self.assertIn("Proofs/Solution.lean", result["report"])

    def test_corrupt_manifest_does_not_certify_the_single_file_wrapper(self):
        winner = self.pool / "results/task/winner/project/Proofs"
        winner.mkdir(parents=True)
        (winner / "Solution.lean").write_text("import A.Basic\n")
        for raw in ("{", "[]", '"not a file list"', '["A/Basic.lean", null]'):
            with self.subTest(raw=raw):
                (self.pool / "source/proof-files.json").write_text(raw)
                result = hj.collect(self.out, "")
                self.assertEqual((result["status"], result["files"]), ("none", []))
                self.assertIn("proof-files.json", result["report"])

    def test_winner_manifest_recovers_order_when_the_source_manifest_is_missing(self):
        winner = self.pool / "results/task/winner/project"
        (winner / "A").mkdir(parents=True)
        (winner / "Proofs").mkdir()
        (winner / "Proofs/Solution.lean").write_text("import A.Main\n")
        paths = ["A/Main.lean", "A/Basic.lean"]
        (winner / "proof-files.json").write_text(json.dumps(paths))
        (winner / paths[0]).write_text("import A.Basic\n")
        (winner / paths[1]).write_text(DONE)
        result = hj.collect(self.out, "")
        self.assertEqual(result["status"], "verified")
        self.assertEqual(result["files"], [{"path": paths[0], "content": "import A.Basic\n"},
                                          {"path": paths[1], "content": DONE}])
        (self.pool / "source/proof-files.json").write_text(json.dumps(["Proofs/Solution.lean"]))
        result = hj.collect(self.out, "")
        self.assertEqual((result["status"], result["files"]), ("none", []))
        self.assertIn("proof-files.json", result["report"])

    def test_report_with_its_candidate(self):
        arts = self.attempt(note="Two declarations drafted.", candidate=None)
        (arts / "candidate.lean").write_text("theorem drafted : 2 = 2 := rfl")
        self.attempt(note="Two declarations drafted.", candidate=str(arts / "candidate.lean"))
        result = hj.collect(self.out, f"pool: x\nREPORT {arts / 'result.json'}\n")
        self.assertEqual(result["status"], "reported")
        self.assertEqual(result["report"], "Two declarations drafted.")
        self.assertEqual(result["files"], [{"path": "Proofs/Solution.lean", "content": "theorem drafted : 2 = 2 := rfl"}])

    def test_an_unfinished_run_keeps_its_candidate(self):
        (self.pool / "source/proof-files.json").write_text(json.dumps(["A/Main.lean", "A/Basic.lean"]))
        arts = self.attempt()
        (arts / "candidate/A").mkdir(parents=True)
        (arts / "candidate/A/Main.lean").write_text("half done")
        self.attempt(last_message="stuck on the induction step", candidate=str(arts / "candidate"))
        result = hj.collect(self.out, "no agent completed the autoprove workflow")
        self.assertEqual(result, {"status": "none", "report": "stuck on the induction step",
                                  "files": [{"path": "A/Main.lean", "content": "half done"}]})

    def test_nothing_at_all(self):
        self.assertEqual(hj.collect(Path(self.dir.name) / "missing", ""), {"status": "none", "files": [], "report": None})


class Patches(unittest.TestCase):
    FILES = {"A.lean": "theorem a : True := by\n  sorry\n", "B.lean": "import A\ntheorem b : True := by\n  sorry\n"}

    def test_update_several_files(self):
        patch = ("*** Begin Patch\n*** Update File: A.lean\n@@\n theorem a : True := by\n-  sorry\n+  trivial\n"
                 "*** Update File: B.lean\n@@ theorem b\n-  sorry\n+  exact a\n*** End Patch")
        changed = hj.apply_patch(self.FILES, patch)
        self.assertEqual(changed, {"A.lean": "theorem a : True := by\n  trivial\n", "B.lean": "import A\ntheorem b : True := by\n  exact a\n"})

    def test_a_hunk_that_does_not_fit(self):
        with self.assertRaises(ValueError):
            hj.apply_patch(self.FILES, "*** Begin Patch\n*** Update File: A.lean\n@@\n-  nonsense\n+  trivial\n*** End Patch")

    def test_tracker_follows_writes_and_patches_per_attempt(self):
        tracker = hj.FileTracker(self.FILES)
        changed = tracker.edit("attempt-000001", "write_file", json.dumps({"path": "A.lean", "content": "theorem a : True := trivial\n"}))
        self.assertEqual(changed, [{"path": "A.lean", "content": "theorem a : True := trivial\n", "sorries": 0, "lines": 2}])
        patch = "*** Begin Patch\n*** Update File: B.lean\n@@\n-  sorry\n+  exact a\n*** End Patch"
        self.assertEqual(tracker.edit("attempt-000001", "apply_patch", json.dumps({"patch": patch}))[0]["sorries"], 0)
        self.assertEqual(tracker.files("attempt-000002"), self.FILES)       # another agent has its own copy
        self.assertEqual(tracker.edit("attempt-000001", "write_file", json.dumps({"path": "Other.lean", "content": "x"})), [])
        # A patch this copy cannot place marks the file as unknown until it is written whole again.
        self.assertEqual(tracker.edit("attempt-000001", "apply_patch", json.dumps({"patch": patch})), [])
        self.assertEqual(tracker.unknown["attempt-000001"], {"B.lean"})
        tracker.seed("attempt-000001", [{"path": "B.lean", "content": "final"}])
        self.assertEqual(tracker.files("attempt-000001")["B.lean"], "final")
        self.assertEqual(tracker.unknown["attempt-000001"], set())


class Arxiv(unittest.TestCase):
    def test_identifiers(self):
        for text, ident in [("2401.01234", "2401.01234"), ("arXiv:2401.01234v3", "2401.01234v3"),
                            ("https://arxiv.org/abs/2401.01234", "2401.01234"), ("https://arxiv.org/pdf/math/0309136v1.pdf", "math/0309136v1"),
                            ("math.AG/0309136", "math.AG/0309136")]:
            self.assertEqual(hj.normalize_arxiv(text), ident)
        for text in ["", "../etc/passwd", "2401.1", "https://example.org/abs/2401.01234"]:
            with self.assertRaises(hj.JobError):
                hj.normalize_arxiv(text)

    def test_source_archive_is_flattened_in_memory(self):
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
            for name, text in {"main.tex": "\\documentclass{amsart}\n\\title{On Things}\n\\begin{document}\n% a comment\nIntro. 50\\% done.\n\\input{sections/one}\n\\end{document}\n",
                               "sections/one.tex": "\\section{One}\nLemma 1.\n", "fig.png": "binary", "notes.tex": "unused\n"}.items():
                data = text.encode()
                info = tarfile.TarInfo(name)
                info.size = len(data)
                archive.addfile(info, io.BytesIO(data))
        text, title = hj.flatten_tex(hj.read_eprint(buffer.getvalue()))
        self.assertEqual(title, "On Things")
        self.assertIn("Lemma 1.", text)
        self.assertIn("50\\% done.", text)
        self.assertNotIn("a comment", text)
        self.assertNotIn("unused", text)

    def test_single_file_and_pdf_sources(self):
        import gzip
        tex = "\\documentclass{article}\\begin{document}Hi\\end{document}"
        self.assertEqual(hj.read_eprint(gzip.compress(tex.encode())), {"main.tex": tex})
        with self.assertRaises(hj.JobError):
            hj.read_eprint(b"%PDF-1.5 ...")


if __name__ == "__main__":
    unittest.main()
