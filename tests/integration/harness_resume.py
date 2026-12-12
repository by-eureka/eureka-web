"""Interrupt a real worker at the terminal PostgREST write, then resume in a fresh process."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
from threading import Event, Thread

WEB = Path(__file__).resolve().parents[2]


def restart_before_delivery(here, controller, job_id, candidate, expected_files, *, workflow):
    row = {"id": job_id, "workflow": workflow, "status": "running", "cancel_requested_at": "2026-01-01T00:00:00Z"}
    first_write = Event()
    disconnected = Event()
    writes = []
    key = here / "local-service-key"
    key.write_text("local-test-only")

    class JobAPI(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, body):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(body).encode())

        def do_GET(self):
            assert self.path == "/rest/v1/jobs?id=eq." + job_id, self.path
            assert self.headers["apikey"] == key.read_text()
            self.reply([row])

        def do_POST(self):
            assert self.path.startswith("/rest/v1/job_events?"), self.path
            events = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            assert events and all(event["job_id"] == job_id for event in events)
            self.reply([])

        def do_PATCH(self):
            update = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if "finished_at" in update:
                assert self.path == f"/rest/v1/jobs?id=eq.{job_id}&status=eq.running", self.path
                if row["status"] != "running":
                    return self.reply([])
                writes.append(update)
                if len(writes) == 1:
                    first_write.set()
                    disconnected.wait(timeout=30)
                    return  # The worker died before this write committed.
            else:
                assert self.path == "/rest/v1/jobs?id=eq." + job_id, self.path
            row.update(update)
            self.reply([row])

    with ThreadingHTTPServer(("127.0.0.1", 0), JobAPI) as store:
        server = Thread(target=store.serve_forever, daemon=True)
        server.start()
        command = [sys.executable, __file__, str(here), job_id]
        env = {**os.environ, "EUREKA_ROOT": str(controller), "PACKAGES": os.environ["HARNESS_PACKAGES"],
               "SUPABASE_URL": f"http://127.0.0.1:{store.server_port}", "SUPABASE_SERVICE_KEY_FILE": str(key),
               "BUILD_CACHE_DIR": str(here / "cache")}
        try:
            with subprocess.Popen(command, env=env) as first:
                try:
                    assert first_write.wait(timeout=180), f"{job_id}: no final write, worker exit {first.poll()}"
                finally:
                    first.kill()
                    first.wait(timeout=10)
                    disconnected.set()
            assert row["status"] == "running" and writes[0]["status"] == "verified", writes[0]["status"]
            # Recovery must use the durable published result. The original candidate is unavailable.
            candidate.rename(candidate.with_name(candidate.name + ".withdrawn"))
            subprocess.run(command, env=env, check=True, timeout=45)
            assert len(writes) == 2 and row["status"] == "verified", row["status"]
            assert row["proof"] == expected_files[0]["content"]
            assert writes[0]["result_files"] == row["result_files"] == expected_files
            assert "stopped by you" in row["log"]
        finally:
            disconnected.set()
            store.shutdown()
            server.join()
    print(f"{job_id}: restarted worker delivered {len(expected_files)} verified file(s)", flush=True)


if __name__ == "__main__":
    sys.path.insert(0, str(WEB))
    import worker

    worker.HERE = Path(sys.argv[1])
    if "--interrupt-delivery" in sys.argv[3:] or "--lose-receipt" in sys.argv[3:]:
        original = worker.rest

        def interrupt_terminal_write(table, method, query="", body=None, **kwargs):
            terminal = (table == "jobs" and method == "PATCH" and "finished_at" in body
                        or table == "rpc/finish_personal_job")
            if terminal and "--interrupt-delivery" in sys.argv:
                os._exit(75)
            result = original(table, method, query, body, **kwargs)
            if terminal:
                os._exit(76)  # Postgres committed, but the caller never handled the response.
            return result

        worker.rest = interrupt_terminal_write
    job, = worker.api("GET", "?id=eq." + sys.argv[2])
    worker.resume(job)
