"""Operator commands against temporary configuration and simulated service responses."""
import io
import json
import os
import runpy
import sys
import tempfile
import unittest
import urllib.error
from contextlib import redirect_stdout
from datetime import datetime
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from unittest.mock import patch


SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"


def load_script(name):
    spec = spec_from_file_location(name, SCRIPTS / (name + ".py"))
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Reply(io.BytesIO):
    def __init__(self, data, status=200):
        super().__init__(json.dumps(data).encode() if data is not None else b"")
        self.status = status


class Lockdown(unittest.TestCase):
    def setUp(self):
        self.script = load_script("lockdown")
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.script.HERE = Path(self.directory.name)
        secrets = self.script.HERE / ".secrets"
        secrets.mkdir()
        (secrets / "supabase-access.token").write_text("fixture-management-token\n")
        self.script.API = "https://management.example.invalid"
        self.output = io.StringIO()
        self.enterContext(redirect_stdout(self.output))
        self.transport = self.enterContext(patch("urllib.request.urlopen"))

    def test_check_reports_drift_without_writing(self):
        settings = dict(self.script.WANTED, disable_signup=False)
        self.transport.return_value = Reply(settings)
        self.assertEqual(self.script.main([]), 1)
        request = self.transport.call_args.args[0]
        self.assertEqual((request.get_method(), request.full_url, request.data),
                         ("GET", self.script.API + "/config/auth", None))
        self.assertIn("NOT  disable_signup = False", self.output.getvalue())

    def test_apply_writes_policy_and_reads_it_back(self):
        self.transport.side_effect = [Reply(None), Reply(self.script.WANTED)]
        self.assertEqual(self.script.main(["apply"]), 0)
        write, read = [args.args[0] for args in self.transport.call_args_list]
        self.assertEqual((write.get_method(), read.get_method()), ("PATCH", "GET"))
        self.assertEqual(json.loads(write.data), self.script.WANTED)
        self.assertEqual(write.get_header("Authorization"), "Bearer fixture-management-token")
        self.assertEqual(write.full_url, read.full_url)

    def test_sql_submits_only_the_selected_file_and_surfaces_service_errors(self):
        sql = self.script.HERE / "example.sql"
        sql.write_text("SELECT 'π';\n")
        self.transport.return_value = Reply([{"result": "π"}])
        self.assertEqual(self.script.main(["sql", str(sql)]), 0)
        request = self.transport.call_args.args[0]
        self.assertEqual((request.get_method(), request.full_url), ("POST", self.script.API + "/database/query"))
        self.assertEqual(json.loads(request.data), {"query": sql.read_text()})
        self.transport.side_effect = urllib.error.HTTPError(request.full_url, 503, "unavailable", {},
                                                           io.BytesIO(b"try again"))
        with self.assertRaisesRegex(SystemExit, "503 try again"):
            self.script.main(["sql", str(sql)])

    def test_invalid_arguments_print_usage_without_calling_the_project(self):
        for args in (["apply", "unexpected"], ["sql"]):
            with self.subTest(args=args):
                self.assertEqual(self.script.main(args), 2)
        with patch.object(sys, "argv", ["lockdown.py", "unknown"]), self.assertRaises(SystemExit) as result:
            runpy.run_path(str(SCRIPTS / "lockdown.py"), run_name="__main__")
        self.assertEqual(result.exception.code, 2)
        self.transport.assert_not_called()


class ProverAccess(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(sys, "path", sys.path.copy()))
        self.script = load_script("prover-access")
        self.rest = self.enterContext(patch.object(self.script.tapis_auth, "rest"))
        self.output = io.StringIO()
        self.enterContext(redirect_stdout(self.output))

    def test_pending_requests_and_accounts(self):
        self.rest.side_effect = [
            [{"status": "requested", "username": "ada", "requested_at": "2026-01-02T00:00:00", "note": "test"}],
            [{"username": name, "email": name + "@example.invalid", "signed_in_at": "2026-01-01T00:00:00"}
             for name in ("ada", "grace")], [{"username": "ada"}],
        ]
        self.assertEqual(self.script.main([]), 0)
        self.assertIn("1 row(s); 1 waiting", self.output.getvalue())
        self.assertEqual(self.script.main(["accounts"]), 0)
        accounts = self.output.getvalue().splitlines()[-2:]
        self.assertTrue(accounts[0].endswith("prover"))
        self.assertFalse(accounts[1].endswith("prover"))
        self.assertEqual([args.args[0] for args in self.rest.call_args_list], [
            "prover_access?select=*&order=status.desc,requested_at.asc",
            "tapis_tokens?select=username,email,signed_in_at&order=signed_in_at.desc",
            "prover_access?status=eq.approved&select=username",
        ])

    def test_approve_deny_and_remove_use_the_same_username(self):
        for action, expected in (("approve", "approved"), ("deny", "denied")):
            self.assertEqual(self.script.main([action, " Ada ", "Grace"]), 0)
            for args, name in zip(self.rest.call_args_list[-2:], ("ada", "grace")):
                endpoint, method, row = args.args
                self.assertEqual((endpoint, method, row["username"], row["status"]),
                                 ("prover_access", "POST", name, expected))
                self.assertIsNotNone(datetime.fromisoformat(row["decided_at"]).utcoffset())
                self.assertEqual(args.kwargs["prefer"], "resolution=merge-duplicates,return=minimal")
        self.assertEqual(self.script.main(["remove", " Ada ", "Grace"]), 0)
        self.assertEqual([args.args for args in self.rest.call_args_list[-2:]], [
            ("prover_access?username=eq.ada", "DELETE"), ("prover_access?username=eq.grace", "DELETE")])

    def test_incomplete_decision_prints_usage(self):
        with patch.object(sys, "argv", ["prover-access.py", "approve"]), self.assertRaises(SystemExit) as result:
            runpy.run_path(str(SCRIPTS / "prover-access.py"), run_name="__main__")
        self.assertEqual(result.exception.code, 2)
        self.rest.assert_not_called()


class TapisClient(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.config = Path(self.directory.name) / "private" / "oauth.json"
        self.enterContext(patch.dict(os.environ, TAPIS_BASE="https://tenant.example.invalid",
                                    PUBLIC_URL="https://portal.example.invalid/", TAPIS_CLIENT_FILE=str(self.config)))
        self.enterContext(patch("builtins.input", return_value=" fixture "))
        self.enterContext(patch("getpass.getpass", return_value="fixture-password"))
        self.transport = self.enterContext(patch("urllib.request.urlopen"))
        self.output = io.StringIO()
        self.enterContext(redirect_stdout(self.output))
        self.callback = "https://portal.example.invalid/auth/tapis/callback"

    def run_client(self, args, responses):
        self.transport.side_effect = responses
        with patch.object(sys, "argv", ["tapis-client.py", *args]):
            runpy.run_path(str(SCRIPTS / "tapis-client.py"), run_name="__main__")

    @staticmethod
    def token():
        return Reply({"result": {"access_token": {"access_token": "fixture-access"}}})

    @staticmethod
    def failure(status, message):
        return urllib.error.HTTPError("https://tenant.example.invalid", status, "error", {},
                                      io.BytesIO(json.dumps({"message": message}).encode()))

    def client(self, name):
        return Reply({"result": {"client_id": name, "client_key": "fixture-key", "callback_url": self.callback}})

    def test_create_default_client_records_only_id_and_key(self):
        name = "eureka-by-eureka-org"
        self.run_client([], [self.token(), self.client(name)])
        grant, create = [args.args[0] for args in self.transport.call_args_list]
        self.assertEqual((grant.full_url, grant.get_method()), ("https://tenant.example.invalid/v3/oauth2/tokens", "POST"))
        self.assertEqual(json.loads(grant.data)["username"], "fixture")
        self.assertIsNone(grant.get_header("X-tapis-token"))
        self.assertEqual((create.full_url, create.get_method()), ("https://tenant.example.invalid/v3/oauth2/clients", "POST"))
        self.assertEqual(create.get_header("X-tapis-token"), "fixture-access")
        self.assertEqual(json.loads(create.data)["callback_url"], self.callback)
        self.assertEqual(json.loads(self.config.read_text()), {"client_id": name, "client_key": "fixture-key"})
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)
        self.assertNotIn("fixture-key", self.output.getvalue())

    def test_existing_client_updates_its_callback(self):
        self.transport.side_effect = [self.token(), self.failure(409, "already registered"), self.client("local-client")]
        with patch.object(sys, "argv", ["tapis-client.py", "local-client"]):
            load_script("tapis-client").main()
        update = self.transport.call_args.args[0]
        self.assertEqual((update.get_method(), update.full_url), ("PUT", "https://tenant.example.invalid/v3/oauth2/clients/local-client"))
        self.assertEqual(json.loads(update.data), {"callback_url": self.callback})
        self.assertEqual(json.loads(self.config.read_text())["client_id"], "local-client")

    def test_failures_preserve_the_previous_configuration(self):
        self.config.parent.mkdir()
        previous = '{"client_id":"previous","client_key":"previous-key"}\n'
        self.config.write_text(previous)
        for message, responses in [
            ("sign-in failed", [self.failure(401, "sign-in refused")]),
            ("updating local-client failed", [self.token(), self.failure(409, "exists"), self.failure(503, "unavailable")]),
            ("its callback is set", [self.token(), self.failure(409, "exists"), Reply({"result": {}})]),
        ]:
            with self.subTest(message=message), self.assertRaisesRegex(SystemExit, message):
                self.run_client(["local-client"], responses)
            self.assertEqual(self.config.read_text(), previous)
