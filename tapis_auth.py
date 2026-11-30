#!/usr/bin/env python3
"""Sign in with Tapis: TACC's OAuth2 authorization-code flow for by-eureka.org. It is the only
way in: an Eureka account can be used only while it is linked to a TACC identity (a row in
`tapis_tokens`), and this service is the only thing that writes that link (schema-lockdown.sql
has the database's side; linked() below is the check the other servers make).

    ./start.sh            (or: python3 tapis_auth.py, with the settings below)

Caddy sends /auth/tapis/* here (Caddyfile.local). The flow:
  1. GET /auth/tapis/login       remember a random `state` in a cookie and send the browser to
                                 Tapis's authorize page (the person signs in at TACC).
  2. GET /auth/tapis/callback    Tapis comes back with ?code&state. The code is exchanged for an
                                 access and a refresh token with the client's key (which never
                                 leaves this server), the person's profile is read from
                                 /v3/oauth2/userinfo, and the matching Supabase user is found or
                                 created (by Tapis username first, then by email: an account
                                 from before the lockdown is claimed by the TACC account with
                                 its email). The tokens and the time of the sign-in go in
                                 `tapis_tokens` (schema-tapis.sql, service role only).
  3. The browser goes back to /app/signin#tapis=<token hash>: a one-time Supabase sign-in link
     the site redeems with verifyOtp, which gives it an ordinary Supabase session. Supabase
     issues that session only within 10 minutes of step 2 and refreshes it for 24 hours.

worker.py uses refresh_access() from here to keep a Tapis access token for the LiteLLM gateway.

The prover's sandboxes are TACC pods (one per proof agent), created with the operator's own TACC
account through the Pods API of the `tacc` tenant, which needs a token of that tenant:
  GET /auth/tapis/login?for=pods   the same flow against TACC_BASE with the client in
                                   TACC_CLIENT_FILE. Only TAPIS_SERVICE_USER may complete it; the
                                   tokens go to PODS_TOKEN_FILE on this server (not to Supabase)
                                   and the browser lands on /app/status#pods=connected.
worker.py uses pods_access() to keep a valid access token in a file the harness reads.
Uses only the standard library.

The OAuth client is created once with scripts/tapis-client.sh, which writes its id and key to
TAPIS_CLIENT_FILE; until then /auth/tapis/login says Tapis sign-in is not set up.

Settings (environment):
  TAPIS_BASE          default https://craftlab.tapis.io: the CRAFT Lab tenant, which signs people in
                      against TACC's directory (any TACC account) and is the tenant of the LiteLLM
                      gateway to VISTA, which accepts only this tenant's tokens
  TAPIS_CLIENT_FILE   default .secrets/tapis-oauth.json ({"client_id": ..., "client_key": ...})
  PUBLIC_URL          default https://by-eureka.org (the callback is PUBLIC_URL/auth/tapis/callback)
  TACC_BASE           default https://tacc.tapis.io: the tenant whose Pods API runs the sandboxes
  TACC_CLIENT_FILE    default .secrets/tapis-oauth-tacc.json (that tenant's OAuth client)
  TAPIS_SERVICE_USER  the TACC username allowed to connect its account for the pods
  PODS_TOKEN_FILE     default .secrets/tacc-pods.json (that account's tokens; mode 0600)
  AUTH_PORT           default 8430 (listens on 127.0.0.1 only)
  SUPABASE_URL, SUPABASE_SERVICE_KEY_FILE   as worker.py
"""

import base64
import hmac
import json
import os
import secrets
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
TAPIS = os.environ.get("TAPIS_BASE", "https://craftlab.tapis.io").rstrip("/")
CLIENT_FILE = Path(os.environ.get("TAPIS_CLIENT_FILE", HERE / ".secrets/tapis-oauth.json"))
PUBLIC_URL = os.environ.get("PUBLIC_URL", "https://by-eureka.org").rstrip("/")
CALLBACK = PUBLIC_URL + "/auth/tapis/callback"
PORT = int(os.environ.get("AUTH_PORT", "8430"))
SUPABASE = os.environ.get("SUPABASE_URL", "https://oqbbhjzhxcjpbaajvvzn.supabase.co").rstrip("/")
SERVICE_KEY_FILE = Path(os.environ.get("SUPABASE_SERVICE_KEY_FILE", HERE / ".secrets/supabase-service.key"))
TACC = os.environ.get("TACC_BASE", "https://tacc.tapis.io").rstrip("/")
TACC_CLIENT_FILE = Path(os.environ.get("TACC_CLIENT_FILE", HERE / ".secrets/tapis-oauth-tacc.json"))
PODS_USER = os.environ.get("TAPIS_SERVICE_USER", "")
PODS_TOKEN_FILE = Path(os.environ.get("PODS_TOKEN_FILE", HERE / ".secrets/tacc-pods.json"))
PODS_STATE = "pods."  # prefix of the `state` of a sign-in that connects the pods account
STATE_COOKIE = "tapis_state"
STATE_TTL = 600  # seconds the person has to finish signing in at TACC


class AuthError(Exception):
    """Something to tell the person, in words."""


# -- HTTP helpers -------------------------------------------------------------------------

def call(url: str, method: str = "GET", body=None, headers: dict | None = None, form: bool = False):
    data = None
    headers = dict(headers or {})
    if body is not None:
        if form:
            data = urllib.parse.urlencode(body).encode()
            headers["Content-Type"] = "application/x-www-form-urlencoded"
        else:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, method=method, data=data, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            raw = response.read()
            return response.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as error:
        raw = error.read()
        try:
            return error.code, json.loads(raw)
        except ValueError:
            return error.code, {"message": raw.decode(errors="replace")[:300]}


def service_headers() -> dict:
    key = SERVICE_KEY_FILE.read_text().strip()
    headers = {"apikey": key}
    if key.startswith("eyJ"):  # legacy service_role JWT; sb_secret_ keys go in apikey only
        headers["Authorization"] = f"Bearer {key}"
    return headers


def rest(path: str, method: str = "GET", body=None, prefer: str = "return=representation"):
    status, data = call(f"{SUPABASE}/rest/v1/{path}", method, body,
                        {**service_headers(), "Prefer": prefer})
    if status >= 300:
        raise RuntimeError(f"supabase {path}: {status} {data}")
    return data


def admin(path: str, method: str = "GET", body=None):
    return call(f"{SUPABASE}/auth/v1/admin/{path}", method, body, service_headers())


# -- Tapis ---------------------------------------------------------------------------------

def client(file: Path | None = None) -> dict | None:
    try:
        c = json.loads((file or CLIENT_FILE).read_text())
        return c if c.get("client_id") and c.get("client_key") else None
    except (OSError, ValueError):
        return None


def tokens(grant: dict, pods: bool = False) -> dict:
    """POST /v3/oauth2/tokens with the client's credentials; the result's two token objects.
    `pods`: the TACC tenant and its client instead of the sign-in tenant."""
    c = client(TACC_CLIENT_FILE) if pods else client()
    if not c:
        raise AuthError("Tapis sign-in is not set up on this server yet.")
    basic = base64.b64encode(f"{c['client_id']}:{c['client_key']}".encode()).decode()
    status, data = call((TACC if pods else TAPIS) + "/v3/oauth2/tokens", "POST", grant, {"Authorization": "Basic " + basic})
    result = data.get("result") if isinstance(data, dict) else None
    if status >= 300 or not result or not result.get("access_token"):
        raise AuthError(f"Tapis did not issue a token ({status}: {(data or {}).get('message', '')[:200]})")
    return result


def expiry(token: dict | None) -> str | None:
    """An ISO timestamp from a Tapis token object's expires_at, or now + expires_in."""
    if not token:
        return None
    if token.get("expires_in"):
        return (datetime.now(timezone.utc) + timedelta(seconds=int(token["expires_in"]))).isoformat()
    return token.get("expires_at")


def userinfo(access_token: str, pods: bool = False) -> dict:
    status, data = call((TACC if pods else TAPIS) + "/v3/oauth2/userinfo", headers={"X-Tapis-Token": access_token})
    profile = (data or {}).get("result") or {}
    if status >= 300 or not profile.get("username"):
        raise AuthError(f"Tapis did not return your profile ({status})")
    return profile


def store(username: str, user_id: str, email: str, result: dict, signed_in: bool = False) -> None:
    """Keep the identity's tokens. `signed_in`: the person just signed in at TACC, which is what
    lets Supabase start a session for the account (a token refresh by the worker does not)."""
    refresh = result.get("refresh_token") or {}
    now = datetime.now(timezone.utc).isoformat()
    rest("tapis_tokens", "POST", {
        **({"signed_in_at": now} if signed_in else {}),
        "username": username, "user_id": user_id, "email": email,
        "access_token": result["access_token"]["access_token"],
        "access_expires_at": expiry(result["access_token"]),
        "refresh_token": refresh.get("refresh_token", ""),
        "refresh_expires_at": expiry(refresh),
        "updated_at": now,
    }, prefer="resolution=merge-duplicates,return=minimal")


_linked: dict[str, tuple[float, str | None]] = {}  # user id -> (checked until, TACC username)


def linked(user_id: str | None, cache_seconds: float = 60) -> str | None:
    """The TACC username an Eureka account is linked to, or None: the account never signed in
    with TACC and may not use anything. The other servers call this for every caller."""
    if not user_id:
        return None
    cached = _linked.get(user_id)
    if cached and cached[0] > time.monotonic():
        return cached[1]
    rows = rest(f"tapis_tokens?user_id=eq.{urllib.parse.quote(user_id)}&select=username")
    username = rows[0]["username"] if rows else None
    if len(_linked) > 5000:
        _linked.clear()
    _linked[user_id] = (time.monotonic() + cache_seconds, username)
    return username


def may_prove(user_id: str | None) -> bool:
    """Whether the operator approved the account's TACC username for the prover (prover_access)."""
    username = linked(user_id)
    if not username:
        return False
    rows = rest(f"prover_access?username=eq.{urllib.parse.quote(username)}&status=eq.approved&select=username")
    return bool(rows)


def refresh_access(username: str, valid_for: int = 0) -> str | None:
    """A Tapis access token for `username` that stays valid at least `valid_for` seconds,
    refreshing it (and storing the new pair) when needed. None when there is no usable
    refresh token: the person has to sign in with Tapis again."""
    rows = rest(f"tapis_tokens?username=eq.{urllib.parse.quote(username)}&select=*")
    if not rows:
        return None
    row = rows[0]
    left = datetime.fromisoformat(row["access_expires_at"]).timestamp() - time.time()
    if left > valid_for + 60:
        return row["access_token"]
    if not row["refresh_token"]:
        return None
    try:
        result = tokens({"grant_type": "refresh_token", "refresh_token": row["refresh_token"]})
    except AuthError as error:
        print("tapis refresh for", username, "failed:", error, flush=True)
        return None
    if not result.get("refresh_token"):
        result["refresh_token"] = {"refresh_token": row["refresh_token"], "expires_at": row["refresh_expires_at"]}
    store(username, row["user_id"], row["email"], result)
    return result["access_token"]["access_token"]


# -- The operator's TACC account for the pods ---------------------------------------------

def jwt_expiry(token: str) -> float:
    """The `exp` of a JWT as a Unix time (0 when it cannot be read). Not a signature check."""
    try:
        payload = token.split(".")[1]
        return float(json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4))).get("exp", 0))
    except (IndexError, ValueError, AttributeError, TypeError):
        return 0.0


def save_pods(username: str, result: dict, previous: dict | None = None) -> dict:
    refresh = result.get("refresh_token") or {}
    record = {
        "username": username,
        "access_token": result["access_token"]["access_token"],
        "access_expires_at": expiry(result["access_token"]),
        "refresh_token": refresh.get("refresh_token") or (previous or {}).get("refresh_token", ""),
        "refresh_expires_at": expiry(refresh) or (previous or {}).get("refresh_expires_at"),
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }
    PODS_TOKEN_FILE.parent.mkdir(mode=0o700, exist_ok=True)
    scratch = PODS_TOKEN_FILE.with_suffix(".tmp")
    scratch.touch(mode=0o600)
    scratch.write_text(json.dumps(record) + "\n")
    os.replace(scratch, PODS_TOKEN_FILE)
    return record


def pods_access(valid_for: int = 0) -> tuple[str | None, str]:
    """(token, detail): a TACC-tenant access token for the Pods API that stays valid at least
    `valid_for` seconds, refreshed when needed. None, with the reason in words, when the
    operator has to connect the account (again)."""
    try:
        record = json.loads(PODS_TOKEN_FILE.read_text())
    except (OSError, ValueError):
        return None, "no TACC account connected for the pods"
    token = record.get("access_token") or ""
    left = jwt_expiry(token) - time.time()
    if left > valid_for + 60:
        return token, f"token of {record.get('username') or 'the operator'}"
    if not record.get("refresh_token"):
        return (token, "token expires soon and cannot be refreshed") if left > 60 else (None, "the TACC token expired")
    try:
        result = tokens({"grant_type": "refresh_token", "refresh_token": record["refresh_token"]}, pods=True)
    except AuthError as error:
        # A token that is still good for a while is better than none (Tapis has bad hours).
        return (token, f"refresh failed, using the current token ({error})") if left > 60 else (None, f"TACC token refresh failed: {error}")
    record = save_pods(record.get("username", ""), result, record)
    return record["access_token"], f"token of {record.get('username') or 'the operator'}"


def complete_pods(code: str) -> None:
    """Exchange the code at the TACC tenant and keep the operator's tokens for the pods."""
    result = tokens({"grant_type": "authorization_code", "code": code, "redirect_uri": CALLBACK}, pods=True)
    username = userinfo(result["access_token"]["access_token"], pods=True)["username"]
    if not PODS_USER or username != PODS_USER:
        raise AuthError("Only the operator's TACC account can be connected for the proof pods.")
    save_pods(username, result)
    print("tapis pods account connected:", username, flush=True)


# -- Supabase users ------------------------------------------------------------------------

def supabase_user(username: str, email: str) -> tuple[str, str]:
    """(user id, email) of the Eureka account for this Tapis identity: the one it signed in to
    before, else the account with its email (one from before the lockdown, claimed now), else a
    new account. The id is "" for a claimed account; sign_in_link() finds it."""
    rows = rest(f"tapis_tokens?username=eq.{urllib.parse.quote(username)}&select=user_id")
    if rows:
        status, user = admin(f"users/{rows[0]['user_id']}")
        if status == 200 and user.get("email"):
            return user["id"], user["email"]
    status, user = admin("users", "POST", {
        "email": email, "email_confirm": True,
        "user_metadata": {"tapis_username": username}, "app_metadata": {"tapis_username": username},
    })
    if status < 300:
        return user["id"], email
    # Already registered (a GitHub or email account from before the lockdown): the link below
    # signs in to that account, which this TACC identity now owns.
    return "", email


def sign_in_link(email: str) -> tuple[str, str]:
    """(user id, token hash) of a one-time magic link, without sending any email."""
    status, data = admin("generate_link", "POST", {"type": "magiclink", "email": email})
    if status >= 300:
        raise AuthError(f"could not sign you in ({status}: {data.get('msg') or data.get('message', '')})")
    props = data.get("properties") or data
    user = data.get("user") or data
    if not props.get("hashed_token"):
        raise AuthError("could not sign you in (no sign-in token)")
    return user.get("id", ""), props["hashed_token"]


def complete(code: str) -> str:
    """Exchange the code, find the account, keep the tokens: the token hash for the site."""
    result = tokens({"grant_type": "authorization_code", "code": code, "redirect_uri": CALLBACK})
    profile = userinfo(result["access_token"]["access_token"])
    username = profile["username"]
    # Tapis fills email from TACC's directory on a best-effort basis; an account without one
    # gets a placeholder address that is never mailed (sign-in always comes back through here).
    email = (profile.get("email") or "").strip().lower() or f"{username}@users.tapis.tacc.utexas.edu"
    user_id, email = supabase_user(username, email)
    linked_id, token_hash = sign_in_link(email)
    account = user_id or linked_id
    owner = rest(f"tapis_tokens?user_id=eq.{urllib.parse.quote(account)}&select=username")
    if owner and owner[0]["username"] != username:
        # The account with this email belongs to another TACC identity; never hand it over.
        raise AuthError("An Eureka account with your TACC email is linked to a different TACC username. "
                        "Ask us to sort it out: we cannot sign you in to it.")
    store(username, account, email, result, signed_in=True)
    if not user_id:  # a claimed account: record whose it is now, where only the service can write
        admin(f"users/{account}", "PUT", {"app_metadata": {"tapis_username": username}})
        print("tapis sign-in:", username, "claimed the earlier account", account, flush=True)
    print("tapis sign-in:", username, flush=True)
    _linked.pop(account, None)
    return token_hash


# -- HTTP server ---------------------------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    server_version = "tapis-auth"

    def log_message(self, fmt, *args):  # no query strings (codes) in the log
        print(self.command, self.path.split("?")[0], args[1] if len(args) > 1 else "", flush=True)

    def redirect(self, location: str, cookie: str | None = None) -> None:
        self.send_response(302)
        self.send_header("Location", location)
        self.send_header("Cache-Control", "no-store")
        if cookie:
            self.send_header("Set-Cookie", cookie)
        self.end_headers()

    def back(self, fragment: dict) -> None:
        clear = f"{STATE_COOKIE}=; Path=/auth/tapis; Max-Age=0; HttpOnly; Secure; SameSite=Lax"
        self.redirect(PUBLIC_URL + "/app/signin#" + urllib.parse.urlencode(fragment), clear)

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        query = dict(urllib.parse.parse_qsl(url.query))
        if url.path == "/auth/tapis/login":
            pods = query.get("for") == "pods"
            c = client(TACC_CLIENT_FILE) if pods else client()
            if not c:
                return self.back({"tapis_error": "Tapis sign-in is not set up on this server yet."})
            state = (PODS_STATE if pods else "") + secrets.token_urlsafe(32)
            target = (TACC if pods else TAPIS) + "/v3/oauth2/authorize?" + urllib.parse.urlencode({
                "client_id": c["client_id"], "redirect_uri": CALLBACK, "response_type": "code", "state": state})
            return self.redirect(target, f"{STATE_COOKIE}={state}; Path=/auth/tapis; Max-Age={STATE_TTL}; "
                                         "HttpOnly; Secure; SameSite=Lax")
        if url.path == "/auth/tapis/callback":
            cookies = dict(p.strip().split("=", 1) for p in self.headers.get("Cookie", "").split(";") if "=" in p)
            expected = cookies.get(STATE_COOKIE, "")
            if query.get("error"):
                return self.back({"tapis_error": f"Tapis: {query.get('error_description') or query['error']}"})
            if not expected or not hmac.compare_digest(expected, query.get("state", "")):
                return self.back({"tapis_error": "The sign-in expired or came from elsewhere; please try again."})
            if not query.get("code"):
                return self.back({"tapis_error": "Tapis sent no authorization code."})
            if expected.startswith(PODS_STATE):
                clear = f"{STATE_COOKIE}=; Path=/auth/tapis; Max-Age=0; HttpOnly; Secure; SameSite=Lax"
                try:
                    complete_pods(query["code"])
                    return self.redirect(PUBLIC_URL + "/app/status#pods=connected", clear)
                except AuthError as error:
                    return self.redirect(PUBLIC_URL + "/app/status#" + urllib.parse.urlencode({"pods_error": str(error)}), clear)
                except Exception as error:
                    print("tapis pods callback failed:", type(error).__name__, error, flush=True)
                    return self.redirect(PUBLIC_URL + "/app/status#" + urllib.parse.urlencode({"pods_error": "Connecting the TACC account failed on our side."}), clear)
            try:
                return self.back({"tapis": complete(query["code"])})
            except AuthError as error:
                return self.back({"tapis_error": str(error)})
            except Exception as error:
                print("tapis callback failed:", type(error).__name__, error, flush=True)
                return self.back({"tapis_error": "Signing in with Tapis failed on our side; please try again."})
        if url.path == "/auth/tapis/health":
            body = json.dumps({"configured": client() is not None}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            return self.wfile.write(body)
        self.send_error(404)


def main() -> None:
    SERVICE_KEY_FILE.read_text()
    print(f"tapis auth on 127.0.0.1:{PORT}; callback {CALLBACK};",
          "client configured" if client() else f"no client yet ({CLIENT_FILE})", flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()


if __name__ == "__main__":
    sys.exit(main())
