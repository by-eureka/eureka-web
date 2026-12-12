#!/usr/bin/env bash
# Build the site and start Caddy (localhost:8080), the Cloudflare Tunnel for
# by-eureka.org, and the job worker. Logs and PIDs go to logs/. Safe to rerun:
# anything already running is left alone.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.local/bin:$PATH"
mkdir -p logs

(cd site && npm run build --silent)

# Settings for the worker and the Tapis sign-in: prover.env (the harness checkout, the
# credentials jobs are served with, the pod image) and, while a VISTA deployment is in use,
# vista.env (its endpoint and key; edit it when the deployment moves).
set -a
[ -f vista.env ] && source vista.env
[ -f prover.env ] && source prover.env
set +a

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
# Projects as git repositories; /repo/* and /github/* in Caddyfile.local.
start repos python3 -u project_git.py
# Warm TACC pods for the prover (prover.env: WARM_PODS); its pods are deleted when it stops.
if [ "${WARM_PODS:-0}" -gt 0 ] && [ "${TAPIS_PODS:-1}" = 1 ] && [ -n "${POD_IMAGE:-}" ]; then
    harness=${EUREKA_ROOT:-$HOME/eureka-stable}
    TAPIS_TOKEN_FILE="$PWD/.secrets/tacc-access.token" TAPIS_SCRATCH_MIB="${POD_SCRATCH_MIB:-4096}" \
    TAPIS_TIME_TO_STOP=$(( ${JOB_TIMEOUT:-7200} + 1800 )) PATH="$HOME/.elan/bin:$PATH" \
        start warm python3 -u "$harness/scripts/tapis-pod.py" pool "$PWD/warm" "$WARM_PODS" "$POD_IMAGE" \
            "${POD_MEMORY_MIB:-8192}" "$(( ${POD_CPUS:-1} * 1000 ))" "$(cat "$harness/examples/simple/lean-toolchain")" "${WARM_IDLE_SECONDS:-1800}"
fi
# The worker drives the harness, whose sandboxes (and, on this host, verifier) need Docker. A shell opened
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
