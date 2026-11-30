#!/usr/bin/env python3
"""Supabase's side of "TACC accounts only": apply or check the auth settings.

    scripts/lockdown.py            show the settings that matter and whether each is as it must be
    scripts/lockdown.py apply      set them (after schema-lockdown.sql has been run)
    scripts/lockdown.py sql FILE   run a schema file on the project's database

What must hold:
  * the access-token hook is on and is public.tacc_access_token_hook (schema-lockdown.sql): no
    token, new or refreshed, for an account that is not linked to a TACC identity;
  * nobody can register: sign-ups off, GitHub off, anonymous users off, phone off;
  * the email provider stays ON: tapis_auth.py signs a person in by redeeming a one-time link
    it makes with the service key, which is that provider's verify step. The hook is what keeps
    an emailed link, a password or anything else from starting a session.
Needs a Supabase personal access token in .secrets/supabase-access.token (Management API).
"""
import json
import sys
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
PROJECT = "oqbbhjzhxcjpbaajvvzn"
API = f"https://api.supabase.com/v1/projects/{PROJECT}"
WANTED = {
    "hook_custom_access_token_enabled": True,
    "hook_custom_access_token_uri": "pg-functions://postgres/public/tacc_access_token_hook",
    "disable_signup": True,
    "external_github_enabled": False,
    "external_anonymous_users_enabled": False,
    "external_phone_enabled": False,
    "external_email_enabled": True,
}


def call(path: str, method: str = "GET", body=None):
    token = (HERE / ".secrets/supabase-access.token").read_text().strip()
    request = urllib.request.Request(API + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                     headers={"Authorization": "Bearer " + token, "Content-Type": "application/json", "User-Agent": "curl/8"})
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return json.loads(response.read() or b"null")
    except urllib.error.HTTPError as error:
        sys.exit(f"Supabase {method} {path}: {error.code} {error.read().decode()[:800]}")


def check() -> bool:
    config = call("/config/auth")
    good = True
    for key, wanted in WANTED.items():
        ok = config.get(key) == wanted
        good &= ok
        print(f"{'ok ' if ok else 'NOT'}  {key} = {config.get(key)!r}" + ("" if ok else f"   (must be {wanted!r})"))
    return good


def main(args: list[str]) -> int:
    if args[:1] == ["apply"]:
        call("/config/auth", "PATCH", WANTED)
    elif args[:1] == ["sql"] and len(args) == 2:
        print(call("/database/query", "POST", {"query": Path(args[1]).read_text()}))
        return 0
    elif args:
        print(__doc__)
        return 2
    return 0 if check() else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
