"""Provider responses, configuration, cache expiry and HTTP lifecycle of the sign-in service."""
import io
import json
import os
import runpy
import tempfile
import unittest
import urllib.error
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlsplit

import tapis_auth
import tests.test_tapis_auth as fixtures


class Transport(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.key = Path(directory, "service-key")
        self.key.write_text("fixture-key\n")
        self.enterContext(patch.object(tapis_auth, "SERVICE_KEY_FILE", self.key))
        self.enterContext(patch.object(tapis_auth, "SUPABASE", "https://supabase.example.invalid"))
        self.open = self.enterContext(patch("urllib.request.urlopen"))

    def reply(self, data, status):
        response = io.BytesIO(data)
        response.status = status
        self.open.return_value = response

    def test_rest_writes_json_and_admin_reads_an_empty_response(self):
        self.reply(b'[{"ok":true}]', 201)
        self.assertEqual(tapis_auth.rest("example", "POST", {"count": 2}), [{"ok": True}])
        request = self.open.call_args.args[0]
        self.assertEqual((request.full_url, request.get_method()), ("https://supabase.example.invalid/rest/v1/example", "POST"))
        self.assertEqual(request.get_header("Apikey"), "fixture-key")
        self.assertIsNone(request.get_header("Authorization"))
        self.assertEqual(request.get_header("Prefer"), "return=representation")
        self.assertEqual(json.loads(request.data), {"count": 2})
        self.key.write_text("eyJ-fixture\n")
        self.reply(b"", 200)
        self.assertEqual(tapis_auth.admin("users/fixture"), (200, {}))
        request = self.open.call_args.args[0]
        self.assertEqual(request.full_url, "https://supabase.example.invalid/auth/v1/admin/users/fixture")
        self.assertEqual(request.get_header("Authorization"), "Bearer eyJ-fixture")
        self.assertIsNone(request.data)

    def test_form_encoding_and_failed_provider_responses(self):
        url = "https://tenant.example.invalid/form"
        self.reply(b'{}', 200)
        tapis_auth.call(url, "POST", {"name": "a + b"}, form=True)
        request = self.open.call_args.args[0]
        self.assertEqual(request.get_header("Content-type"), "application/x-www-form-urlencoded")
        self.assertEqual(parse_qs(request.data.decode()), {"name": ["a + b"]})
        for body in (b'{"message":"unavailable"}', b"unavailable"):
            self.open.side_effect = urllib.error.HTTPError(url, 503, "failure", {}, io.BytesIO(body))
            with self.subTest(body=body), self.assertRaisesRegex(RuntimeError, "503.*unavailable"):
                tapis_auth.rest("example")


class Identity(unittest.TestCase):
    def test_client_configuration_and_unavailable_providers(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        config = root / "client"
        with patch.object(tapis_auth, "CLIENT_FILE", config):
            self.assertIsNone(tapis_auth.client())
            with self.assertRaisesRegex(tapis_auth.AuthError, "not set up"):
                tapis_auth.tokens({"grant_type": "refresh_token"})
            for raw in ("{", '{"client_id":"demo"}'):
                config.write_text(raw)
                self.assertIsNone(tapis_auth.client())
            config.write_text('{"client_id":"demo","client_key":"fixture-key"}')
            self.assertEqual(tapis_auth.client(config)["client_id"], "demo")
        with patch.object(tapis_auth, "call", return_value=(503, {})), self.assertRaisesRegex(tapis_auth.AuthError, "profile"):
            tapis_auth.userinfo("fixture-token")

    def test_link_lookup_reuses_cached_identity_until_expiry_and_bounds_cache_size(self):
        with patch.object(tapis_auth, "_linked", {}), patch.object(tapis_auth.time, "monotonic") as now, \
                patch.object(tapis_auth, "rest", side_effect=[[{"username": "ada"}], []]) as lookup:
            now.return_value = 100
            self.assertEqual(tapis_auth.linked("id", 10), "ada")
            now.return_value = 109
            self.assertEqual(tapis_auth.linked("id", 10), "ada")
            self.assertEqual(lookup.call_count, 1)
            tapis_auth._linked.update({str(i): (101, None) for i in range(5000)})
            now.return_value = 111
            self.assertIsNone(tapis_auth.linked("id", 10))
            self.assertEqual(tapis_auth._linked, {"id": (121, None)})

    def test_refresh_recovers_without_rotating_the_refresh_token(self):
        fake = fixtures.Fake(self)
        row = {"user_id": "id", "email": "ada@example.invalid", "access_token": "old", "access_expires_at": fixtures.iso(-1),
               "refresh_token": "", "refresh_expires_at": fixtures.iso(10000)}
        fake.rows = [row]
        self.assertIsNone(tapis_auth.refresh_access("ada"))
        row["refresh_token"] = "saved-refresh"
        with patch.object(tapis_auth, "tokens", side_effect=tapis_auth.AuthError("provider offline")):
            self.assertIsNone(tapis_auth.refresh_access("ada"))
        self.assertFalse(fake.stored)
        with patch.object(tapis_auth, "tokens", return_value={"access_token": {"access_token": "fresh", "expires_in": 3600}}):
            self.assertEqual(tapis_auth.refresh_access("ada"), "fresh")
        self.assertEqual(fake.stored[-1]["refresh_token"], "saved-refresh")
        self.assertEqual(fake.stored[-1]["refresh_expires_at"], row["refresh_expires_at"])

    def test_pods_token_without_refresh_reports_remaining_time(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        with patch.object(tapis_auth, "PODS_TOKEN_FILE", root / "pods.json"):
            for seconds, message in [(300, "expires soon"), (-10, "expired")]:
                token = fixtures.jwt(seconds)
                tapis_auth.save_pods("ada", {"access_token": {"access_token": token}})
                actual, detail = tapis_auth.pods_access(1800)
                self.assertEqual(actual, token if seconds > 0 else None)
                self.assertIn(message, detail)
            tapis_auth.save_pods("ada", {"access_token": {"access_token": "unreadable"}})
            self.assertEqual(tapis_auth.pods_access(), (None, "the TACC token expired"))

    def test_removed_account_and_unavailable_sign_in_link(self):
        fake = fixtures.Fake(self)
        fake.rows = [{"user_id": "removed-id"}]
        self.assertEqual(tapis_auth.supabase_user("ada", "ada@example.invalid"), ("new-id", "ada@example.invalid"))
        for reply, message in [((503, {"msg": "service busy"}), "service busy"), ((200, {"properties": {}}), "no sign-in token")]:
            with self.subTest(reply=reply), patch.object(tapis_auth, "admin", return_value=reply), self.assertRaisesRegex(tapis_auth.AuthError, message):
                tapis_auth.sign_in_link("ada@example.invalid")


class Service(unittest.TestCase):
    def test_callback_failure_routes_and_cookie_cleanup(self):
        expected = [
            ("/auth/tapis/login", None, "not set up", "signin"),
            ("/auth/tapis/callback?error=access_denied", None, "access_denied", "signin"),
            ("/auth/tapis/callback?state=s", None, "no authorization code", "signin"),
            ("/auth/tapis/callback?state=s&code=c", tapis_auth.AuthError("provider busy"), "provider busy", "signin"),
            ("/auth/tapis/callback?state=s&code=c", RuntimeError("temporary"), "please try again", "signin"),
            ("/auth/tapis/callback?state=pods.s&code=c", RuntimeError("temporary"), "Connecting the TACC account failed", "status"),
        ]
        for route, error, message, destination in expected:
            pods = destination == "status"
            with self.subTest(route=route, error=error), patch.object(tapis_auth, "client", return_value=None), \
                    patch.object(tapis_auth, "complete_pods" if pods else "complete", side_effect=error):
                location, cookie = fixtures.Handler.get(self, route, "tapis_state=" + ("pods.s" if pods else "s"))
                redirect = urlsplit(location)
                self.assertEqual(redirect.path, "/app/" + destination)
                self.assertIn(message, parse_qs(redirect.fragment)["pods_error" if pods else "tapis_error"][0])
                self.assertIn("Max-Age=0", cookie)

    def test_health_status_and_unknown_routes(self):
        handler = tapis_auth.Handler.__new__(tapis_auth.Handler)
        handler.wfile = io.BytesIO()
        handler.send_response = Mock()
        handler.send_header = Mock()
        handler.end_headers = Mock()
        handler.send_error = Mock()
        with patch.object(tapis_auth, "client", return_value={"client_id": "fixture"}):
            handler.path = "/auth/tapis/health"
            handler.do_GET()
        handler.send_response.assert_called_once_with(200)
        self.assertEqual(json.loads(handler.wfile.getvalue()), {"configured": True})
        handler.send_header.assert_any_call("Content-Length", str(len(handler.wfile.getvalue())))
        handler.path = "/missing"
        handler.do_GET()
        handler.send_error.assert_called_once_with(404)
        handler.send_header.reset_mock()
        handler.redirect("/app/status")
        self.assertNotIn("Set-Cookie", [call.args[0] for call in handler.send_header.call_args_list])

    def test_server_entry_point_binds_to_loopback_and_checks_configuration(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        key = root / "service-key"
        key.write_text("fixture-key")
        with patch.dict(os.environ, SUPABASE_SERVICE_KEY_FILE=str(key), TAPIS_CLIENT_FILE=str(root / "missing"), AUTH_PORT="8049"), \
                patch("http.server.ThreadingHTTPServer") as server, redirect_stdout(io.StringIO()) as output, self.assertRaises(SystemExit):
            runpy.run_path(tapis_auth.__file__, run_name="__main__")
        self.assertEqual(server.call_args.args[0], ("127.0.0.1", 8049))
        server.return_value.serve_forever.assert_called_once_with()
        self.assertIn("no client yet", output.getvalue())
