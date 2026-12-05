"""Check the job builder against a real harness checkout: python3 tests/contracts/harness_jobs_contract.py PATH."""
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import harness_jobs as jobs


class HarnessJobContract(unittest.TestCase):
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
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    HARNESS = Path(sys.argv.pop()).resolve()
    unittest.main()
