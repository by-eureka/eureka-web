"""The external TACC OAuth tenant for the isolated browser test."""
from base64 import b64encode
from contextlib import contextmanager
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import secrets
from threading import Thread
from urllib.parse import parse_qs, urlencode, urlsplit


@contextmanager
def test_tenant(callback):
    client = {"client_id": "browser-test", "client_key": secrets.token_hex(16)}
    authorization = "Basic " + b64encode(f"{client['client_id']}:{client['client_key']}".encode()).decode()
    codes = {}
    owner, visitor = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
    accounts = {
        owner: {"username": "proof_reader", "email": "proof-reader@example.test"},
        visitor: {"username": "proof_visitor", "email": "proof-visitor@example.test"},
    }

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def result(self, body):
            payload = json.dumps({"result": body}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def do_GET(self):
            uri = urlsplit(self.path)
            if uri.path == "/v3/oauth2/userinfo":
                account = accounts.get(self.headers.get("X-Tapis-Token"))
                return self.result(account) if account else self.send_error(403)
            query = parse_qs(uri.query)
            if (uri.path != "/v3/oauth2/authorize" or query.get("redirect_uri") != [callback]
                    or query.get("client_id") != [client["client_id"]] or not query.get("state")):
                return self.send_error(400)
            code = secrets.token_urlsafe(24)
            cookies = SimpleCookie(self.headers.get("Cookie", ""))
            selected = cookies.get("eureka_test_account")
            codes[code] = visitor if selected and selected.value == "visitor" else owner
            self.send_response(302)
            self.send_header("Location", callback + "?" + urlencode({"state": query["state"][0], "code": code}))
            self.end_headers()

        def do_POST(self):
            if self.path != "/v3/oauth2/tokens" or self.headers.get("Authorization") != authorization:
                return self.send_error(403)
            grant = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if grant.get("code") not in codes or grant.get("redirect_uri") != callback:
                return self.send_error(400)
            access = codes.pop(grant["code"])
            self.result({"access_token": {"access_token": access, "expires_in": 3600},
                         "refresh_token": {"refresh_token": secrets.token_urlsafe(24), "expires_in": 7200}})

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", client
        finally:
            server.shutdown()
            thread.join()
