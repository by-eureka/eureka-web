#!/usr/bin/env bash
# Build the site and start Caddy (localhost:8080), the Cloudflare Tunnel for
# by-eureka.org, and the job worker. Logs and PIDs go to logs/. Safe to rerun:
# anything already running is left alone.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.local/bin:$PATH"
mkdir -p logs

(cd site && npm run build --silent)

# The current Vista endpoint and key for the worker; edit vista.env when it moves.
[ -f vista.env ] || { echo "vista.env is missing: it must set BASE_URL and API_KEY_FILE" >&2; exit 1; }
set -a; source vista.env; set +a

start() {  # name command...
    local name=$1; shift
    if [ -f "logs/$name.pid" ] && kill -0 "$(cat "logs/$name.pid")" 2>/dev/null; then
        echo "$name already running (pid $(cat "logs/$name.pid"))"
        return
    fi
    nohup "$@" > "logs/$name.log" 2>&1 &
    echo $! > "logs/$name.pid"
    echo "started $name (pid $!)"
}

start caddy caddy run --config Caddyfile.local --adapter caddyfile
start tunnel cloudflared tunnel --config cloudflared.yml run
# Sign in with Tapis (OAuth2 with TACC); /auth/tapis/* in Caddyfile.local.
start auth python3 -u tapis_auth.py
# The worker drives the harness, whose sandboxes need Docker. A shell opened
# before joining the docker group needs sg, which must record the worker's own
# PID so stop.sh can stop it.
if id -nG | grep -qw docker; then
    start worker python3 -u worker.py
elif [ -f logs/worker.pid ] && kill -0 "$(cat logs/worker.pid)" 2>/dev/null; then
    echo "worker already running (pid $(cat logs/worker.pid))"
else
    sg docker -c 'nohup python3 -u worker.py > logs/worker.log 2>&1 & echo $! > logs/worker.pid'
    echo "started worker (pid $(cat logs/worker.pid))"
fi
