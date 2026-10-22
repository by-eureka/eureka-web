#!/usr/bin/env python3
"""Sign in with Tapis: TACC's OAuth2 authorization-code flow for by-eureka.org.

    ./start.sh            (or: python3 tapis_auth.py, with the settings below)

Caddy sends /auth/tapis/* here (Caddyfile.local). The flow:
  1. GET /auth/tapis/login       remember a random `state` in a cookie and send the browser to
                                 Tapis's authorize page (the person signs in at TACC).
  2. GET /auth/tapis/callback    Tapis comes back with ?code&state. The code is exchanged for an
                                 access and a refresh token with the client's key (which never
                                 leaves this server), the person's profile is read from
                                 /v3/oauth2/userinfo, and the matching Supabase user is found or
                                 created (by Tapis username first, then by email). The tokens go
                                 in `tapis_tokens` (schema-tapis.sql, service role only).
  3. The browser goes back to /app/signin#tapis=<token hash>: a one-time Supabase sign-in link
     the site redeems with verifyOtp, which gives it an ordinary Supabase session.

worker.py uses refresh_access() from here to keep a Tapis access token for the LiteLLM gateway.
Uses only the standard library.

The OAuth client is created once with scripts/tapis-client.sh, which writes its id and key to
TAPIS_CLIENT_FILE; until then /auth/tapis/login says Tapis sign-in is not set up.

Settings (environment):
  TAPIS_BASE          default https://craftlab.tapis.io: the CRAFT Lab tenant, which signs people in
                      against TACC's directory (any TACC account) and is the tenant of the LiteLLM
                      gateway to VISTA, which accepts only this tenant's tokens
  TAPIS_CLIENT_FILE   default .secrets/tapis-oauth.json ({"client_id": ..., "client_key": ...})
  PUBLIC_URL          default https://by-eureka.org (the callback is PUBLIC_URL/auth/tapis/callback)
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

def client() -> dict | None:
    try:
        c = json.loads(CLIENT_FILE.read_text())
        return c if c.get("client_id") and c.get("client_key") else None
    except (OSError, ValueError):
        return None


def tokens(grant: dict) -> dict:
    """POST /v3/oauth2/tokens with the client's credentials; the result's two token objects."""
    c = client()
    if not c:
        raise AuthError("Tapis sign-in is not set up on this server yet.")
    basic = base64.b64encode(f"{c['client_id']}:{c['client_key']}".encode()).decode()
    status, data = call(TAPIS + "/v3/oauth2/tokens", "POST", grant, {"Authorization": "Basic " + basic})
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


def userinfo(access_token: str) -> dict:
    status, data = call(TAPIS + "/v3/oauth2/userinfo", headers={"X-Tapis-Token": access_token})
    profile = (data or {}).get("result") or {}
    if status >= 300 or not profile.get("username"):
        raise AuthError(f"Tapis did not return your profile ({status})")
    return profile


def store(username: str, user_id: str, email: str, result: dict) -> None:
    refresh = result.get("refresh_token") or {}
    rest("tapis_tokens", "POST", {
        "username": username, "user_id": user_id, "email": email,
        "access_token": result["access_token"]["access_token"],
        "access_expires_at": expiry(result["access_token"]),
        "refresh_token": refresh.get("refresh_token", ""),
        "refresh_expires_at": expiry(refresh),
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }, prefer="resolution=merge-duplicates,return=minimal")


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


# -- Supabase users ------------------------------------------------------------------------

def supabase_user(username: str, email: str) -> tuple[str, str]:
    """(user id, email) of the Eureka account for this Tapis identity: the one it signed in to
    before, else the account with its email, else a new account."""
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
    # Already registered (GitHub or email sign-in): the link below signs in to that account.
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
    store(username, user_id or linked_id, email, result)
    print("tapis sign-in:", username, flush=True)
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
            c = client()
            if not c:
                return self.back({"tapis_error": "Tapis sign-in is not set up on this server yet."})
            state = secrets.token_urlsafe(32)
            target = TAPIS + "/v3/oauth2/authorize?" + urllib.parse.urlencode({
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
