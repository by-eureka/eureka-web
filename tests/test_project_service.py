"""Public project service contracts with Git, account lookup and transport supplied in memory."""
from contextlib import redirect_stderr, redirect_stdout
import io
import json
from pathlib import Path
import re
import runpy
import sys
from tempfile import TemporaryDirectory
from types import ModuleType
import unittest
from unittest.mock import Mock, call, patch
from urllib.error import HTTPError

import project_git as pg


PID = "00000000-0000-4000-8000-000000000031"
RID = "00000000-0000-4000-8000-000000000032"
USER = {"id": "reader", "email": "reader@example.test"}
PROJECT = {"id": PID, "user_id": "owner", "is_public": False}
REV = "a" * 40


class Accounts(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(pg, "sessions", {}))
        root = Path(self.enterContext(TemporaryDirectory()))
        key = root / "key"
        key.write_text("fixture")
        self.enterContext(patch.object(pg, "SERVICE_KEY_FILE", key))
        self.transport = self.enterContext(patch.object(pg.urllib.request, "urlopen"))
        self.linked = self.enterContext(patch.object(pg.tapis_auth, "linked", return_value=True))

    def test_linked_readers_are_cached_for_a_minute_then_checked_again(self):
        response = json.dumps({**USER, "email": USER["email"].upper()}).encode()
        self.transport.side_effect = [io.BytesIO(response), io.BytesIO(response)]
        with patch.object(pg.time, "time", return_value=100) as now:
            self.assertIsNone(pg.user_of(None))
            self.assertEqual(pg.user_of("session"), USER)
            request = self.transport.call_args.args[0]
            self.assertEqual(request.get_header("Authorization"), "Bearer session")
            self.assertTrue(request.full_url.endswith("/auth/v1/user"))
            now.return_value = 159
            self.assertEqual(pg.user_of("session"), USER)
            self.assertEqual(self.transport.call_count, 1)
            now.return_value = 160
            self.linked.return_value = False
            self.assertIsNone(pg.user_of("session"))
            self.assertEqual(self.linked.call_args_list, [call(USER["id"]), call(USER["id"])])

    def test_identity_lookup_requires_a_confirmed_account_and_bounds_the_cache(self):
        self.transport.side_effect = [HTTPError("http://localhost", 401, "expired", {}, None), io.BytesIO(b"{}"),
                                      io.BytesIO(b'{"id":"reader"}')]
        self.assertIsNone(pg.user_of("expired"))
        self.assertIsNone(pg.user_of("unknown"))
        self.assertEqual(pg.sessions, {})
        pg.sessions.update({str(n): (0, USER) for n in range(2001)})
        self.assertEqual(pg.user_of("current"), {"id": "reader", "email": ""})
        self.assertEqual(set(pg.sessions), {"current"})

    def test_project_and_membership_queries_distinguish_missing_public_and_invited_projects(self):
        with patch.object(pg, "rest", side_effect=[[], [PROJECT], [{"role": "editor"}], [], []]) as db:
            for project_id in ("unknown", PID):
                with self.assertRaises(pg.Refused) as error:
                    pg.project(project_id)
                self.assertEqual(error.exception.status, 404)
            self.assertEqual(pg.project(PID), PROJECT)
            self.assertEqual(pg.role_in(PROJECT, {**USER, "id": "owner"}), "owner")
            self.assertEqual(pg.role_in(PROJECT, USER), "editor")
            self.assertIn("project_id=eq." + PID, db.call_args.args[0])
            self.assertIsNone(pg.role_in(PROJECT, USER))
            self.assertEqual(pg.role_in({**PROJECT, "is_public": True}, USER), "public")
            self.assertIsNone(pg.role_in(PROJECT, None))
            self.assertEqual(pg.role_in({**PROJECT, "is_public": True}, None), "public")

    def test_a_feed_outage_is_logged_separately_from_the_completed_project_action(self):
        with patch.object(pg, "rest", side_effect=OSError("activity unavailable")), redirect_stdout(io.StringIO()) as output:
            pg.event(PID, USER, "restored", {"commit": REV})
        self.assertIn("restored", output.getvalue())


class ServiceHTTP(unittest.TestCase):
    def setUp(self):
        self.identity = self.enterContext(patch.object(pg, "user_of", return_value=USER))
        self.dispatch = self.enterContext(patch.object(pg, "dispatch", return_value={"head": REV}))

    def request(self, method="GET", route=None, data=b"", **headers):
        handler = object.__new__(pg.Handler)
        handler.command = method
        handler.path = route or f"/repo/{PID}/tree?ref=proof"
        handler.headers = {"Authorization": "Bearer session", "Content-Length": str(len(data)), **headers}
        handler.rfile, handler.wfile = io.BytesIO(data), io.BytesIO()
        handler.send_response, handler.send_header, handler.end_headers = Mock(), Mock(), Mock()
        getattr(handler, "do_" + method)()
        return handler

    def assert_reply(self, handler, status, expected):
        handler.send_response.assert_called_once_with(status)
        raw = handler.wfile.getvalue()
        self.assertEqual(json.loads(raw), expected)
        self.assertIn(call("Content-Length", str(len(raw))), handler.send_header.call_args_list)
        self.assertIn(call("Content-Type", "application/json"), handler.send_header.call_args_list)
        self.assertIn(call("Cache-Control", "no-store"), handler.send_header.call_args_list)

    def test_signed_in_read_and_write_keep_the_query_and_utf8_contents(self):
        self.assert_reply(self.request(), 200, {"head": REV})
        self.identity.assert_called_once_with("session")
        self.dispatch.assert_called_once_with("GET", PID, ["tree"], USER, {}, {"ref": "proof"})
        body = {"changes": [{"path": "Main.lean", "content": "∀ n"}]}
        handler = self.request("POST", f"/repo/{PID}/commit", json.dumps(body).encode())
        self.assert_reply(handler, 200, {"head": REV})
        self.assertEqual(self.dispatch.call_args.args, ("POST", PID, ["commit"], USER, body, {}))

    def test_registered_routes_receive_the_matched_project_and_request(self):
        handler = Mock(return_value={"synced": True})
        pattern = re.compile(r"/repo/([^/]+)/sync$")
        with patch.object(pg, "routes_extra", [("GET", pattern, handler), ("POST", pattern, handler)]):
            request = self.request("POST", f"/repo/{PID}/sync")
        self.assert_reply(request, 200, {"synced": True})
        match, user, body, query, caller = handler.call_args.args
        self.assertEqual((match.group(1), user, body, query, caller), (PID, USER, {}, {}, request))
        self.dispatch.assert_not_called()

    def test_client_errors_have_a_status_and_json_message(self):
        for data, headers, status, message in [(b"[1]", {}, 400, "expected a JSON object"),
                                              (b"{", {}, 400, "the request is not JSON"),
                                              (b"", {"Content-Length": "12000001"}, 413, "too large")]:
            with self.subTest(message=message):
                self.assert_reply(self.request("POST", data=data, **headers), status, {"error": message})
        self.assert_reply(self.request(route="/repo"), 404, {"error": "not found"})
        self.identity.return_value = None
        self.assert_reply(self.request(Authorization=""), 401, {"error": "sign in with your TACC account"})
        self.identity.assert_called_with(None)
        self.dispatch.assert_not_called()

    def test_project_conflicts_job_validation_and_service_failures_have_distinct_responses(self):
        for error, status, message in [(pg.Refused("save again", 409), 409, "save again"),
                                       (pg.harness_jobs.JobError("missing module"), 400, "missing module"),
                                       (OSError("disk unavailable"), 500, "that failed on our side; please try again")]:
            with self.subTest(status=status), redirect_stdout(io.StringIO()):
                self.dispatch.side_effect = error
                self.assert_reply(self.request(), status, {"error": message})
        self.dispatch.side_effect = BrokenPipeError()
        self.request().send_response.assert_not_called()

    def test_request_log_keeps_the_route_and_status_without_query_values(self):
        handler = self.request()
        with redirect_stdout(io.StringIO()) as log:
            handler.log_message("", "request", 200)
            handler.log_message("")
        self.assertEqual(log.getvalue().splitlines()[0], f"GET /repo/{PID}/tree 200")
        self.assertNotIn("ref=proof", log.getvalue())


class ProjectRouting(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.enterContext(patch.object(pg, "HERE", self.root))
        self.enterContext(patch.object(pg, "project", return_value=PROJECT))
        self.role = self.enterContext(patch.object(pg, "role_in", return_value="editor"))
        self.exists = self.enterContext(patch.object(pg, "exists", return_value=True))
        self.enterContext(patch.object(pg, "rev", return_value=REV))
        self.init = self.enterContext(patch.object(pg, "init", return_value=REV))

    def test_every_write_route_hands_the_same_project_and_body_to_its_operation(self):
        self.assertEqual(pg.dispatch("POST", PID, ["init"], USER, {}, {}), {"head": REV})
        self.init.assert_called_once_with(PID, USER)
        self.exists.return_value = False
        body = {"message": "review"}
        for route, name, args in [(["commit"], "save", (PID, USER, body)), (["restore"], "restore", (PID, USER, body)),
                                  (["sources"], "add_source", (PID, USER, body)), (["requests"], "ask", (PID, PROJECT, USER, body)),
                                  *[(["requests", RID, action], "resolve", (PID, USER, RID, action, body))
                                    for action in ("accept", "reject", "cancel")]]:
            with self.subTest(route=route), patch.object(pg, name, return_value={"saved": True}) as operation:
                self.assertEqual(pg.dispatch("POST", PID, route, USER, body, {}), {"saved": True})
                operation.assert_called_once_with(*args)
        self.assertEqual(self.init.call_count, 8)
        self.assertTrue((self.root / "warm" / "activity").is_file())

    def test_unknown_operations_and_unavailable_warm_pool_leave_ordinary_reads_working(self):
        (self.root / "warm").write_text("pool offline")
        with patch.object(pg, "suggestion", return_value={"request": RID}) as suggestion:
            self.assertEqual(pg.dispatch("GET", PID, ["requests", RID], USER, {}, {}), {"request": RID})
            suggestion.assert_called_once_with(PID, RID)
        for method in ("GET", "POST"):
            with self.assertRaises(pg.Refused) as err:
                pg.dispatch(method, PID, ["unknown"], USER, {}, {})
            self.assertEqual(err.exception.status, 404)
        self.exists.return_value = False
        with patch.object(pg, "rev", return_value=None), self.assertRaisesRegex(pg.Refused, "no such file"):
            pg.dispatch("GET", PID, ["file"], USER, {}, {"path": "Main.lean"})

    def test_only_writers_can_change_a_project(self):
        for role, user, status in [(None, None, 401), (None, USER, 403), ("public", None, 401), ("viewer", USER, 403)]:
            with self.subTest(role=role, status=status), self.assertRaises(pg.Refused) as err:
                self.role.return_value = role
                pg.dispatch("POST", PID, ["init"], user, {}, {})
            self.assertEqual(err.exception.status, status)
        self.init.assert_not_called()


class Commands(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.key = self.root / "fixture-key"
        self.key.write_text("fixture")
        self.enterContext(patch.object(pg, "SERVICE_KEY_FILE", self.key))
        self.enterContext(patch.object(pg, "REPOS", self.root / "repos"))
        self.enterContext(patch.object(pg, "BACKUP_BUCKET", "test-backups"))

    def run_command(self, *args):
        with patch.object(sys, "argv", ["project_git.py", *args]), redirect_stdout(io.StringIO()):
            return pg.main()

    def test_backup_exit_status_and_fetch_match_the_operator_command(self):
        with patch.object(pg, "backup_round", side_effect=[(3, 0), (2, 1)]) as backup:
            self.assertEqual(self.run_command("backup"), 0)
            self.assertEqual(self.run_command("backup"), 1)
            self.assertEqual(backup.call_args_list, [call(everything=True), call(everything=True)])
        bundle = self.root / "project.bundle"
        bundle.write_bytes(b"prior backup")
        with patch.object(pg, "storage", side_effect=[OSError("absent"), b"new bundle"]) as storage:
            with self.assertRaises(OSError):
                self.run_command("fetch-backup", PID, str(bundle))
            self.assertEqual(bundle.read_bytes(), b"prior backup")
            self.assertEqual(self.run_command("fetch-backup", PID, str(bundle)), 0)
            storage.assert_called_with("GET", f"object/test-backups/{PID}.bundle")
            self.assertEqual(bundle.read_bytes(), b"new bundle")

    def test_usage_errors_return_immediately_and_help_is_available_before_configuration(self):
        with patch.object(pg, "ThreadingHTTPServer") as server, redirect_stderr(io.StringIO()):
            for args in [("fetch-backup",), ("fetch-backup", "unknown", "test.bundle"), ("bakup",)]:
                with self.subTest(args=args), self.assertRaises(SystemExit) as err:
                    self.run_command(*args)
                self.assertEqual(err.exception.code, 2)
            with patch.object(pg, "BACKUP_BUCKET", ""), self.assertRaises(SystemExit) as err:
                self.run_command("backup")
            self.assertEqual(err.exception.code, 2)
            server.assert_not_called()
        with patch.object(sys, "argv", ["project_git.py", "--help"]), redirect_stdout(io.StringIO()) as out, self.assertRaises(SystemExit) as err:
            runpy.run_path(pg.__file__, run_name="__main__")
        self.assertEqual(err.exception.code, 0)
        self.assertIn("fetch-backup", out.getvalue())

    def test_serving_starts_the_configured_backup_worker_and_closes_the_http_server(self):
        for bucket, module in [("test", ModuleType("project_github")), ("", None)]:
            with self.subTest(bucket=bucket), patch.object(pg, "BACKUP_BUCKET", bucket), \
                 patch.dict(sys.modules, project_github=module), patch.object(pg.threading, "Thread") as worker, \
                 patch.object(pg, "ThreadingHTTPServer") as server:
                self.assertEqual(self.run_command(), 0)
                server.assert_called_once_with(("127.0.0.1", pg.PORT), pg.Handler)
                server.return_value.__enter__.return_value.serve_forever.assert_called_once_with()
                server.return_value.__exit__.assert_called_once()
                if bucket:
                    worker.assert_called_once_with(target=pg.backup_loop, daemon=True)
                    worker.return_value.start.assert_called_once()
                else:
                    worker.assert_not_called()
