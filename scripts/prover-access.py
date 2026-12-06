#!/usr/bin/env python3
"""Who may use the prover: the operator's approval per TACC username (schema-lockdown.sql).

    scripts/prover-access.py                    everyone who asked or was decided, requests first
    scripts/prover-access.py approve <username> [<username> ...]
    scripts/prover-access.py deny <username> [...]
    scripts/prover-access.py remove <username> [...]     forget the row (the person can ask again)
    scripts/prover-access.py accounts           every TACC account that has signed in

A username can be approved before the person has ever signed in. Uses the service key
(.secrets/supabase-service.key); run it on the server.
"""
import sys
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import tapis_auth  # noqa: E402


def main(args: list[str]) -> int:
    if not args:
        rows = tapis_auth.rest("prover_access?select=*&order=status.desc,requested_at.asc")
        for row in rows:
            print(f"{row['status']:10} {row['username']:20} {row['requested_at'][:10]}  {row['note']}")
        print(f"{len(rows)} row(s); {sum(r['status'] == 'requested' for r in rows)} waiting")
        return 0
    if args[0] == "accounts":
        rows = tapis_auth.rest("tapis_tokens?select=username,email,signed_in_at&order=signed_in_at.desc")
        approved = {r["username"] for r in tapis_auth.rest("prover_access?status=eq.approved&select=username")}
        for row in rows:
            print(f"{row['username']:20} {row['email']:40} last sign-in {row['signed_in_at'][:16]}  {'prover' if row['username'] in approved else ''}")
        return 0
    if args[0] in ("approve", "deny") and args[1:]:
        status = "approved" if args[0] == "approve" else "denied"
        now = datetime.now(timezone.utc).isoformat()
        for name in args[1:]:
            tapis_auth.rest("prover_access", "POST", {"username": name.strip().lower(), "status": status, "decided_at": now},
                            prefer="resolution=merge-duplicates,return=minimal")
            print(status, name)
        return 0
    if args[0] == "remove" and args[1:]:
        for name in args[1:]:
            username = urllib.parse.quote(name.strip().lower(), safe="")
            tapis_auth.rest(f"prover_access?username=eq.{username}", "DELETE", prefer="return=minimal")
            print("removed", name)
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
