#!/bin/bash
# Safe restart — waits until no open positions before restarting Enchiridion.
# Use this instead of `pm2 restart meridian` when making code/config changes.

STATE="/home/kii/ai-studio/agents/enchiridion/state.json"
PM2_APP="meridian"
MAX_WAIT=3600  # give up after 1 hour
waited=0

echo "Checking for open positions before restarting Enchiridion..."

while true; do
    positions=$(python3 -c "
import json
try:
    s = json.load(open('$STATE'))
    print(len(s.get('positions', {})))
except:
    print(0)
")

    if [ "$positions" -eq 0 ]; then
        echo "No open positions. Restarting Enchiridion..."
        pm2 restart "$PM2_APP"
        echo "Done. Status:"
        pm2 list | grep "$PM2_APP" || true
        exit 0
    fi

    echo "[$waited s] $positions position(s) still open — waiting 30s..."
    sleep 30
    waited=$((waited + 30))

    if [ "$waited" -ge "$MAX_WAIT" ]; then
        echo "Timed out after ${MAX_WAIT}s. Positions still open. Restart cancelled."
        echo "Force restart with: pm2 restart $PM2_APP"
        exit 1
    fi
done
