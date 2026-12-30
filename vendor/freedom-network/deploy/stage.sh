#!/usr/bin/env bash
set -euo pipefail
umask 027
target=/opt/freedom-v1
if systemctl is-active --quiet freedom-web.service; then
  echo "The web service is already live. Stage in a new directory for a future release."
  exit 1
fi
test -f /opt/freedom/data/freedom_db.json
if ! id freedom >/dev/null 2>&1; then
  useradd --system --user-group --home-dir /var/lib/freedom --shell /usr/sbin/nologin freedom
fi
install -d -m 0755 "$target" "$target/runtime" "$target/app" /etc/freedom
install -d -m 0700 -o freedom -g freedom /var/lib/freedom /var/log/freedom
if ! test -e /var/lib/freedom/freedom.sqlite; then
  install -m 0600 -o freedom -g freedom /opt/freedom/data/freedom_db.json /var/lib/freedom/freedom_db.json
fi
if ! test -f /etc/freedom/service.env; then
  umask 077
  openssl rand -hex 12 > /etc/freedom/invite
  {
    echo 'FREEDOM_ORIGIN=https://server.example.invalid'
    echo 'FREEDOM_STUN_URLS=stun:192.0.2.100:3478'
    echo 'FREEDOM_TURN_URLS=turn:192.0.2.100:3478?transport=udp,turn:192.0.2.100:3478?transport=tcp'
    printf 'FREEDOM_TURN_SECRET=%s\n' "$(openssl rand -hex 32)"
    printf 'FREEDOM_INVITE_CODE=%s\n' "$(cat /etc/freedom/invite)"
  } > /etc/freedom/service.env
fi
umask 022
tar xzf /home/USER/freedom-release.tgz -C "$target/app" --no-same-owner --no-same-permissions
chmod -R go-w "$target/app"
cd "$target"
npm install --ignore-scripts --no-fund --no-audit --prefix runtime --save-exact node-linux-x64@24.24.0
export PATH="$target/runtime/node_modules/node-linux-x64/bin:$PATH"
node -v
cd app/server
npm ci --ignore-scripts --no-fund --no-audit --omit=dev
cd ..
runuser -u freedom -- "$target/runtime/node_modules/node-linux-x64/bin/node" --test server/test/*.test.mjs
install -m 0644 deploy/freedom.service /run/systemd/system/freedom-preview.service
systemctl daemon-reload
systemctl restart freedom-preview.service
curl -fsS --retry 5 --retry-connrefused --retry-delay 1 http://127.0.0.1:9444/freedom/health
