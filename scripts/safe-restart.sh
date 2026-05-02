#!/bin/bash
# Safe restart — waits until no open positions before restarting Meridian.
# Use this instead of `systemctl restart meridian` when making code/config changes.

STATE="/home/kii/ai-studio/agents/meridian/state.json"
MAX_WAIT=3600  # give up after 1 hour
waited=0

echo "Checking for open positions before restarting Meridian..."

while true; do
    positions=$(python3 -c "
import json, sys
try:
    s = json.load(open('$STATE'))
    print(len(s.get('positions', {})))
except:
    print(0)
")

    if [ "$positions" -eq 0 ]; then
        echo "No open positions. Restarting Meridian..."
        sudo systemctl restart meridian
        echo "Done. Status:"
        sudo systemctl status meridian --no-pager -l | tail -5
        exit 0
    fi

    echo "[$waited s] $positions position(s) still open — waiting 30s..."
    sleep 30
    waited=$((waited + 30))

    if [ "$waited" -ge "$MAX_WAIT" ]; then
        echo "Timed out after ${MAX_WAIT}s. Positions still open. Restart cancelled."
        echo "Force restart with: sudo systemctl restart meridian"
        exit 1
    fi
done
