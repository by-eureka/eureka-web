#!/usr/bin/env python3
"""Register by-eureka.org as a Tapis OAuth client, once (for "Sign in with Tapis"), in the
CRAFT Lab tenant (TAPIS_BASE, default https://craftlab.tapis.io; your TACC account works there).

    python3 scripts/tapis-client.py [client_id]

Asks for your TACC username and password (sent only to the tenant, for a short-lived token,
and never stored), creates the client with the callback PUBLIC_URL/auth/tapis/callback, and
writes its id and key to .secrets/tapis-oauth.json (mode 0600), which tapis_auth.py reads.
If the client already exists, its callback is updated and you are asked for the key file.
"""

import getpass
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
TAPIS = os.environ.get("TAPIS_BASE", "https://craftlab.tapis.io").rstrip("/")
CALLBACK = os.environ.get("PUBLIC_URL", "https://by-eureka.org").rstrip("/") + "/auth/tapis/callback"
OUT = Path(os.environ.get("TAPIS_CLIENT_FILE", HERE / ".secrets/tapis-oauth.json"))


def call(path, method="GET", body=None, token=None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["X-Tapis-Token"] = token
    request = urllib.request.Request(TAPIS + path, method=method, headers=headers,
                                     data=json.dumps(body).encode() if body is not None else None)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.status, json.loads(response.read())
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read() or b"{}")


def main():
    client_id = sys.argv[1] if len(sys.argv) > 1 else "eureka-by-eureka-org"
    username = input("TACC username: ").strip()
    password = getpass.getpass("TACC password (not stored): ")
    status, data = call("/v3/oauth2/tokens", "POST",
                        {"username": username, "password": password, "grant_type": "password"})
    del password
    if status >= 300:
        sys.exit(f"sign-in failed ({status}): {data.get('message')}")
    token = data["result"]["access_token"]["access_token"]
    status, data = call("/v3/oauth2/clients", "POST", {
        "client_id": client_id, "callback_url": CALLBACK, "display_name": "Eureka (by-eureka.org)",
        "description": "Sign in with Tapis for the Eureka Lean prover at by-eureka.org"}, token)
    if status < 300:
        result = data["result"]
    else:
        print(f"creating {client_id} failed ({status}): {data.get('message')}")
        status, data = call(f"/v3/oauth2/clients/{client_id}", "PUT", {"callback_url": CALLBACK}, token)
        if status >= 300:
            sys.exit(f"updating {client_id} failed too ({status}): {data.get('message')}")
        result = data["result"]
        if not result.get("client_key"):
            sys.exit(f"{client_id} exists and its callback is set; put its key in {OUT} as "
                     '{"client_id": ..., "client_key": ...}')
    OUT.parent.mkdir(mode=0o700, exist_ok=True)
    OUT.touch(mode=0o600)
    OUT.write_text(json.dumps({"client_id": result["client_id"], "client_key": result["client_key"]}) + "\n")
    print(f"client {result['client_id']} (callback {result['callback_url']}) written to {OUT}")


if __name__ == "__main__":
    main()
