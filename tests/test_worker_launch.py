"""Exercise the handoff between the Web worker and the harness launch command."""
import json
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import worker
from tests.worker_template import write_template


class WorkerLaunch(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.root = root
        self.checkout = root / "controller"
        write_template(self.checkout)
        self.enterContext(patch.multiple(worker, HERE=root, EUREKA=self.checkout, BUILD_CACHE_DIR=root / "cache"))
        self.enterContext(patch.dict(worker.retrieval, on=False))
        self.enterContext(patch.dict(worker.vista, via="direct"))
        self.enterContext(patch.object(worker, "local_jobs", {"job"}))
        self.key = {"api_key": "local-fixture", "model": "research", "base_url": "https://model.example/v1/",
                    "price_input": 2, "price_output": 4}
        self.files = {"Main.lean": "import Helper\ntheorem demo : True := by sorry\n",
                      "Helper.lean": "def helper : Nat := 1\n"}
        self.job = {"id": "job", "theorems": ["demo"], "route": (worker.OWN, self.key), "pool": "local",
                    "workflow": "autoprove", "spec": {"primary": "Main.lean",
                    "files": [{"path": k, "content": v} for k, v in self.files.items()]}}
        self.api = self.enterContext(patch.object(worker, "api", return_value=[]))
        self.finish = self.enterContext(patch.object(worker, "finish"))
        self.wait = self.enterContext(patch.object(worker, "wait"))
        self.launch = self.enterContext(patch.object(worker.subprocess, "run"))
        self.enterContext(patch.object(worker.socket, "getaddrinfo", return_value=[(0, 0, 0, "", ("93.184.216.34", 443))]))

    def test_personal_model_hands_the_complete_prepared_project_to_the_launcher(self):
        def launch(argv, *, env, **kwargs):
            command, project, out, *flags = argv
            self.assertEqual(command, self.checkout / "scripts/run.sh")
            self.assertEqual(project, out.parent / "problem")
            self.assertEqual(json.loads((project / "proof-files.json").read_text()), list(self.files))
            for name, source in self.files.items():
                self.assertEqual((project / name).read_text(), source)
            self.assertIn("autoprove", flags)
            self.assertEqual((env["BASE_URL"], env["MODEL"]), ("https://model.example/v1", "research"))
            key_path = Path(env["API_KEY_FILE"])
            self.assertEqual((key_path.read_text(), stat.S_IMODE(key_path.stat().st_mode)), ("local-fixture", 0o600))
            return subprocess.CompletedProcess(argv, 0, "", "")
        self.launch.side_effect = launch
        worker.run(self.job)
        job, out = self.wait.call_args.args
        self.assertEqual((job["provider"], job["model"]), ("own", "research"))
        self.assertEqual(json.loads((out.parent / "meta.json").read_text())["files"], list(self.files))
        self.assertFalse((out.parent / ".model-key").exists())
        self.finish.assert_not_called()

    def test_failed_prelaunch_record_or_launcher_removes_the_temporary_credential(self):
        for failure in ("database", "launcher"):
            with self.subTest(failure=failure):
                self.job["id"] = failure
                self.api.side_effect = OSError("database unavailable") if failure == "database" else None
                self.launch.side_effect = OSError("launcher unavailable")
                with self.assertRaisesRegex(OSError, failure + " unavailable"):
                    worker.run(self.job)
                self.assertEqual(list((self.root / "runs" / failure).glob("*/.model-key")), [])
        self.assertEqual(self.launch.call_count, 1)
        self.wait.assert_not_called()

    def test_unavailable_provider_settings_end_the_job_before_launch(self):
        self.enterContext(patch.object(worker, "shared_key", return_value=None))
        token = self.enterContext(patch.object(worker, "gateway_token", return_value=None))
        for name, route, reason in [
            ("personal", (worker.OWN, {**self.key, "model": ""}), "no model"),
            ("shared", (worker.SHARED, None), "service's model key"),
            ("gateway", ("vista", None), "none could be refreshed"),
        ]:
            with self.subTest(provider=name):
                self.job.update(id=name, route=route)
                worker.local_jobs.add(name)
                worker.vista["via"] = "litellm"
                worker.run(self.job)
                self.assertEqual(self.finish.call_args.args[1], "failed")
                self.assertIn(reason, self.finish.call_args.args[2])
                self.assertNotIn(name, worker.local_jobs)
        token.assert_called_once_with(worker.JOB_TIMEOUT + 900)
        self.launch.assert_not_called()

    def test_project_request_on_pods_carries_the_pinned_files_cache_and_gateway_token(self):
        self.job.update(project_id="project", request_id="request", pool="tapis", route=("vista", None))
        self.enterContext(patch.dict(worker.vista, via="litellm"))
        self.enterContext(patch.dict(worker.retrieval, on=True))
        self.enterContext(patch.object(worker, "WARM_PODS", True))
        token = self.enterContext(patch.object(worker, "gateway_token", return_value="fixture-token"))
        pinned = self.enterContext(patch.object(worker.project_git, "job_inputs", return_value={**self.job}))
        status = self.enterContext(patch.object(worker, "rest"))
        warm = self.enterContext(patch.object(worker, "touch_activity"))
        def launch(argv, *, env, **kwargs):
            self.assertEqual(Path(env["API_KEY_FILE"]).read_text(), "fixture-token")
            self.assertEqual(env["BASE_URL"], worker.LITELLM_URL)
            self.assertEqual(env["BUILD_CACHE"], str(worker.BUILD_CACHE_DIR / self.job["project_id"]))
            self.assertEqual(env["RETRIEVAL"], "1")
            self.assertEqual(env["EUREKA_WARM_PODS"], str(worker.WARM_DIR))
            self.assertEqual(argv[argv.index("--tapis-backend") + 1], str(self.checkout / "scripts/tapis-pod.py"))
            self.assertEqual((argv[1] / "Helper.lean").read_text(), self.files["Helper.lean"])
            return subprocess.CompletedProcess(argv, 17, "model startup\n", "unavailable")
        self.launch.side_effect = launch
        worker.run(self.job)
        pinned.assert_called_once_with(self.job)
        status.assert_called_once_with("project_requests", "PATCH", "?id=eq.request", {"status": "running"}, prefer="return=minimal")
        token.assert_called_once()
        warm.assert_called_once()
        self.assertEqual(self.finish.call_args.args[1:], ("failed", "model startup\nunavailable"))
        self.assertEqual(list((self.root / "runs").glob("*/*/.model-key")), [])
        self.wait.assert_not_called()

    def test_invalid_project_fails_before_updating_its_request_or_reading_a_model_key(self):
        self.job.update(project_id="project", request_id="request")
        self.enterContext(patch.object(worker.project_git, "job_inputs", side_effect=worker.project_git.Refused("missing revision")))
        worker.run(self.job)
        self.finish.assert_called_once_with(self.job, "failed", "Error: missing revision")
        self.api.assert_not_called()
        self.launch.assert_not_called()
        self.assertNotIn("job", worker.local_jobs)

    def test_direct_vista_launch_keeps_the_paper_on_disk_when_the_post_launch_update_fails(self):
        self.job.update(route=("vista", None), workflow="draft", pool="tapis")
        self.job["spec"]["paper"] = {"name": "paper.tex", "text": "A finite set."}
        self.enterContext(patch.multiple(worker, BASE_URL="https://vista.example/v1", API_KEY_FILE="/operator/key",
                                         VISTA_MODEL="direct", WARM_PODS=False))
        warm = self.enterContext(patch.object(worker, "touch_activity"))
        self.api.side_effect = [[], OSError("update unavailable")]
        self.launch.return_value = subprocess.CompletedProcess([], 0, "", "")
        worker.run(self.job)
        job, out = self.wait.call_args.args
        self.assertEqual((job["provider"], job["model"]), ("vista", "direct"))
        self.assertEqual((out.parent / "problem" / worker.harness_jobs.PAPER_FILE).read_text(), "A finite set.")
        self.assertEqual(self.api.call_args.args[2]["spec"]["paper"], {"name": "paper.tex", "chars": 13})
        env = self.launch.call_args.kwargs["env"]
        self.assertEqual((env["BASE_URL"], env["API_KEY_FILE"]), ("https://vista.example/v1", "/operator/key"))
        self.assertNotIn("EUREKA_WARM_PODS", env)
        warm.assert_not_called()
