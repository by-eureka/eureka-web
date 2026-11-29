#!/usr/bin/env bash
# Stop what start.sh started. A job in progress keeps its harness run going;
# stop that with ~/eureka/scripts/stop.sh runs/<id>/run if needed.
cd "$(dirname "$0")"
for name in worker warm repos auth tunnel caddy; do
    if [ -f "logs/$name.pid" ] && kill "$(cat "logs/$name.pid")" 2>/dev/null; then
        echo "stopped $name"
    fi
    rm -f "logs/$name.pid"
done
