#!/usr/bin/env bash
# Operator-only, one-time activation for imported Freedom profiles
set -euo pipefail
test -t 0
cd /opt/freedom-v1/app
read -rp "Imported Freedom online ID: " online_id
read -rsp "New Freedom password (10 to 128 characters): " pass
printf '\n'
read -rsp "Confirm password: " confirm
printf '\n'
if [[ "$pass" != "$confirm" ]]; then
  echo "Passwords do not match."
  exit 1
fi
printf '%s\n' "$pass" | runuser -u freedom -- env FREEDOM_DATA_DIR=/var/lib/freedom \
    /opt/freedom-v1/runtime/node_modules/node-linux-x64/bin/node \
    /opt/freedom-v1/app/server/activate.mjs "$online_id"
