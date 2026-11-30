"""Unit tests for tapis_auth.py (Sign in with Tapis): the state check, token refresh and
account matching, with Tapis and Supabase faked (no network).

    python3 -m unittest tests.test_tapis_auth -v
"""
import io
import sys
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import tapis_auth  # noqa: E402


def iso(seconds: float) -> str:
    return (datetime.now(timezone.utc) + timedelta(seconds=seconds)).isoformat()


class Fake:
    """Patches tapis_auth's network helpers for one test."""

    def __init__(self, test):
        self.saved = {n: getattr(tapis_auth, n) for n in ("rest", "admin", "call", "client")}
        test.addCleanup(lambda: [setattr(tapis_auth, n, f) for n, f in self.saved.items()])
        self.rows, self.stored, self.token_grants, self.users = [], [], [], {}
        self.owners, self.approved, self.metadata = {}, set(), {}   # user id -> TACC username; usernames
        tapis_auth._linked.clear()
        tapis_auth.client = lambda file=None: {"client_id": "tacc-c" if file else "c", "client_key": "k"}
        self.urls = []
        tapis_auth.rest = self.rest
        tapis_auth.admin = self.admin
        tapis_auth.call = self.call

    def rest(self, path, method="GET", body=None, prefer=""):
        if method == "POST":
            self.stored.append(body)
            return []
        if path.startswith("tapis_tokens?user_id=eq."):
            uid = path.split("eq.", 1)[1].split("&")[0]
            return [{"username": self.owners[uid]}] if uid in self.owners else []
        if path.startswith("prover_access?"):
            name = path.split("username=eq.", 1)[1].split("&")[0]
            return [{"username": name}] if name in self.approved else []
        return self.rows

    def admin(self, path, method="GET", body=None):
        if path == "users" and method == "POST":
            if body["email"] in self.users.values():
                return 422, {"msg": "already registered"}
            self.users["new-id"] = body["email"]
            return 200, {"id": "new-id", "email": body["email"]}
        if path.startswith("users/") and method == "PUT":
            self.metadata[path.split("/", 1)[1]] = body
            return 200, {}
        if path.startswith("users/"):
            uid = path.split("/", 1)[1]
            return (200, {"id": uid, "email": self.users[uid]}) if uid in self.users else (404, {})
        if path == "generate_link":
            uid = next(i for i, e in self.users.items() if e == body["email"])
            return 200, {"id": uid, "email": body["email"], "properties": {"hashed_token": "hash-" + uid}}
        raise AssertionError(path)

    def call(self, url, method="GET", body=None, headers=None, form=False):
        self.urls.append(url)
        if url.endswith("/v3/oauth2/tokens"):
            assert headers["Authorization"].startswith("Basic ")
            self.token_grants.append(body)
            return 201, {"result": {"access_token": {"access_token": "new-access", "expires_in": 14400},
                                    "refresh_token": {"refresh_token": "new-refresh", "expires_in": 31536000}}}
        if url.endswith("/v3/oauth2/userinfo"):
            return 200, {"result": {"username": "alice", "email": "Alice@TACC.utexas.edu"}}
        raise AssertionError(url)


class Refresh(unittest.TestCase):
    def test_valid_token_is_reused(self):
        fake = Fake(self)
        fake.rows = [{"user_id": "u", "email": "e", "access_token": "old", "access_expires_at": iso(3600),
                      "refresh_token": "r", "refresh_expires_at": iso(9e5)}]
        self.assertEqual(tapis_auth.refresh_access("alice", 600), "old")
        self.assertEqual(fake.token_grants, [])

    def test_short_lived_token_is_refreshed_and_stored(self):
        fake = Fake(self)
        fake.rows = [{"user_id": "u", "email": "e", "access_token": "old", "access_expires_at": iso(300),
                      "refresh_token": "r", "refresh_expires_at": iso(9e5)}]
        self.assertEqual(tapis_auth.refresh_access("alice", 7200), "new-access")
        self.assertEqual(fake.token_grants, [{"grant_type": "refresh_token", "refresh_token": "r"}])
        self.assertEqual(fake.stored[0]["refresh_token"], "new-refresh")
        self.assertEqual(fake.stored[0]["user_id"], "u")

    def test_unknown_user(self):
        Fake(self)
        self.assertIsNone(tapis_auth.refresh_access("nobody"))


class Complete(unittest.TestCase):
    def test_new_account(self):
        fake = Fake(self)
        self.assertEqual(tapis_auth.complete("code"), "hash-new-id")
        self.assertEqual(fake.token_grants[0]["grant_type"], "authorization_code")
        self.assertEqual(fake.token_grants[0]["redirect_uri"], tapis_auth.CALLBACK)
        self.assertEqual(fake.stored[0]["email"], "alice@tacc.utexas.edu")
        self.assertEqual(fake.stored[0]["user_id"], "new-id")
        self.assertIn("signed_in_at", fake.stored[0])  # what lets Supabase start the session

    def test_a_token_refresh_is_not_a_sign_in(self):
        fake = Fake(self)
        fake.rows = [{"user_id": "u", "email": "e", "access_token": "old", "access_expires_at": iso(300),
                      "refresh_token": "r", "refresh_expires_at": iso(9e5)}]
        tapis_auth.refresh_access("alice", 7200)
        self.assertNotIn("signed_in_at", fake.stored[0])

    def test_existing_account_with_same_email(self):
        fake = Fake(self)
        fake.users["github-id"] = "alice@tacc.utexas.edu"
        self.assertEqual(tapis_auth.complete("code"), "hash-github-id")
        self.assertEqual(fake.stored[0]["user_id"], "github-id")
        self.assertEqual(fake.metadata["github-id"], {"app_metadata": {"tapis_username": "alice"}})

    def test_account_of_another_tacc_identity_is_never_handed_over(self):
        fake = Fake(self)
        fake.users["bob-id"] = "alice@tacc.utexas.edu"   # bob's account carries alice's TACC email
        fake.owners["bob-id"] = "bob"
        with self.assertRaises(tapis_auth.AuthError):
            tapis_auth.complete("code")
        self.assertEqual(fake.stored, [])

    def test_returning_tapis_user_keeps_account_even_if_email_changed(self):
        fake = Fake(self)
        fake.users["first-id"] = "old@example.edu"
        fake.rows = [{"user_id": "first-id"}]
        fake.owners["first-id"] = "alice"
        self.assertEqual(tapis_auth.complete("code"), "hash-first-id")


class Linked(unittest.TestCase):
    """What the other servers ask about every caller."""

    def test_only_an_account_that_signed_in_with_tacc_is_linked(self):
        fake = Fake(self)
        fake.owners["u1"] = "alice"
        self.assertEqual(tapis_auth.linked("u1"), "alice")
        self.assertIsNone(tapis_auth.linked("github-only"))
        self.assertIsNone(tapis_auth.linked(None))

    def test_proving_needs_the_operators_approval(self):
        fake = Fake(self)
        fake.owners.update({"u1": "alice", "u2": "bob"})
        fake.approved.add("alice")
        self.assertTrue(tapis_auth.may_prove("u1"))
        self.assertFalse(tapis_auth.may_prove("u2"))
        self.assertFalse(tapis_auth.may_prove("github-only"))


class Handler(unittest.TestCase):
    def get(self, path, cookie=""):
        handler = tapis_auth.Handler.__new__(tapis_auth.Handler)
        handler.path, handler.command, handler.request_version = path, "GET", "HTTP/1.1"
        handler.headers = {"Cookie": cookie}
        handler.wfile = io.BytesIO()
        handler.requestline = "GET " + path
        handler.client_address = ("127.0.0.1", 0)
        handler.close_connection = True
        handler.do_GET()
        head = handler.wfile.getvalue().decode()
        location = next((l.split(": ", 1)[1] for l in head.split("\r\n") if l.startswith("Location: ")), "")
        cookie = next((l.split(": ", 1)[1] for l in head.split("\r\n") if l.startswith("Set-Cookie: ")), "")
        return location, cookie

    def test_login_sets_state_and_redirects(self):
        Fake(self)
        location, cookie = self.get("/auth/tapis/login")
        query = parse_qs(urlsplit(location).query)
        self.assertTrue(location.startswith(tapis_auth.TAPIS + "/v3/oauth2/authorize?"))
        self.assertEqual(query["redirect_uri"], [tapis_auth.CALLBACK])
        self.assertIn(f"tapis_state={query['state'][0]};", cookie)
        self.assertIn("HttpOnly", cookie)

    def test_callback_rejects_wrong_state(self):
        fake = Fake(self)
        location, _ = self.get("/auth/tapis/callback?code=c&state=forged", "tapis_state=real")
        self.assertIn("#tapis_error=", location)
        self.assertEqual(fake.token_grants, [])

    def test_callback_rejects_missing_cookie(self):
        fake = Fake(self)
        location, _ = self.get("/auth/tapis/callback?code=c&state=s")
        self.assertIn("#tapis_error=", location)
        self.assertEqual(fake.token_grants, [])

    def test_callback_signs_in(self):
        Fake(self)
        location, cookie = self.get("/auth/tapis/callback?code=c&state=s1", "tapis_state=s1")
        self.assertEqual(location, tapis_auth.PUBLIC_URL + "/app/signin#tapis=hash-new-id")
        self.assertIn("Max-Age=0", cookie)


def jwt(seconds: float) -> str:
    import base64, json
    body = base64.urlsafe_b64encode(json.dumps({"exp": time.time() + seconds}).encode()).decode().rstrip("=")
    return f"h.{body}.s"


class Pods(unittest.TestCase):
    """The operator's TACC-tenant account for the proof pods (kept in a file on the server)."""

    def setUp(self):
        import tempfile
        self.fake = Fake(self)
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        saved = (tapis_auth.PODS_TOKEN_FILE, tapis_auth.PODS_USER)
        self.addCleanup(lambda: [setattr(tapis_auth, n, v) for n, v in zip(("PODS_TOKEN_FILE", "PODS_USER"), saved)])
        tapis_auth.PODS_TOKEN_FILE = Path(self.dir.name) / "tacc-pods.json"
        tapis_auth.PODS_USER = "alice"

    def test_login_goes_to_the_tacc_tenant_with_its_client(self):
        location, cookie = Handler.get(self, "/auth/tapis/login?for=pods")
        query = parse_qs(urlsplit(location).query)
        self.assertTrue(location.startswith(tapis_auth.TACC + "/v3/oauth2/authorize?"))
        self.assertEqual(query["client_id"], ["tacc-c"])
        self.assertTrue(query["state"][0].startswith(tapis_auth.PODS_STATE))
        self.assertIn(f"tapis_state={query['state'][0]};", cookie)

    def test_operator_connects_and_tokens_stay_on_the_server(self):
        location, _ = Handler.get(self, "/auth/tapis/callback?code=c&state=pods.s1", "tapis_state=pods.s1")
        self.assertEqual(location, tapis_auth.PUBLIC_URL + "/app/status#pods=connected")
        self.assertTrue(all(u.startswith(tapis_auth.TACC) for u in self.fake.urls))
        self.assertEqual(self.fake.stored, [])                       # nothing in Supabase
        import json
        record = json.loads(tapis_auth.PODS_TOKEN_FILE.read_text())
        self.assertEqual((record["username"], record["access_token"], record["refresh_token"]), ("alice", "new-access", "new-refresh"))
        self.assertEqual(tapis_auth.PODS_TOKEN_FILE.stat().st_mode & 0o777, 0o600)

    def test_only_the_operator_may_connect(self):
        tapis_auth.PODS_USER = "someone-else"
        location, _ = Handler.get(self, "/auth/tapis/callback?code=c&state=pods.s1", "tapis_state=pods.s1")
        self.assertIn("/app/status#pods_error=", location)
        self.assertFalse(tapis_auth.PODS_TOKEN_FILE.exists())

    def test_access_token_is_reused_then_refreshed(self):
        self.assertEqual(tapis_auth.pods_access()[0], None)
        good = jwt(7200)
        tapis_auth.save_pods("alice", {"access_token": {"access_token": good, "expires_in": 7200},
                                       "refresh_token": {"refresh_token": "r1", "expires_in": 9e5}})
        self.assertEqual(tapis_auth.pods_access(1800)[0], good)
        self.assertEqual(self.fake.token_grants, [])
        token, _ = tapis_auth.pods_access(3 * 3600)                  # not valid that long: refresh
        self.assertEqual(token, "new-access")
        self.assertEqual(self.fake.token_grants, [{"grant_type": "refresh_token", "refresh_token": "r1"}])
        self.assertTrue(self.fake.urls[-1].startswith(tapis_auth.TACC))

    def test_failed_refresh_keeps_a_token_that_still_works(self):
        good = jwt(1200)
        tapis_auth.save_pods("alice", {"access_token": {"access_token": good, "expires_in": 1200},
                                       "refresh_token": {"refresh_token": "r1", "expires_in": 9e5}})
        tapis_auth.call = lambda *a, **k: (400, {"message": "Failure to generate an access token; please try again later."})
        token, detail = tapis_auth.pods_access(1800)
        self.assertEqual(token, good)
        self.assertIn("refresh failed", detail)
        tapis_auth.save_pods("alice", {"access_token": {"access_token": jwt(-10), "expires_in": 0},
                                       "refresh_token": {"refresh_token": "r1", "expires_in": 9e5}})
        self.assertIsNone(tapis_auth.pods_access(1800)[0])


if __name__ == "__main__":
    unittest.main()
