#!/usr/bin/env bash
set -euo pipefail
cd /opt/freedom-v1/app/deploy
site=/etc/nginx/sites-available/freedom
backup=/etc/freedom/nginx-before-web.conf
test ! -e "$backup"
test ! -e /etc/systemd/system/freedom-web.service
test -s /etc/freedom/invite
systemctl is-active --quiet freedom-preview
systemctl is-active --quiet freedom-turn
cp -p "$site" "$backup"
install -m 0644 freedom-web.conf /etc/freedom/web.conf
install -m 0644 freedom.service /etc/systemd/system/freedom-web.service
rollback() {
  cp -p "$backup" "$site"
  nginx -t && systemctl reload nginx
  systemctl disable --now freedom-web.service
  systemctl start freedom-preview.service
}
trap rollback ERR
systemctl daemon-reload
systemctl stop freedom-preview.service
systemctl enable --now freedom-web.service
curl -fsS --retry 6 --retry-delay 1 --retry-connrefused http://127.0.0.1:9444/freedom/health | grep -F '"inviteRequired":true'
python3 - <<'PY'
from pathlib import Path
site = Path('/etc/nginx/sites-available/freedom')
value = site.read_text()
marker = '    location / {\n        proxy_pass http://127.0.0.1:9443;'
assert value.count(marker) == 1
site.write_text(value.replace(marker,'    include /etc/freedom/web.conf;\n\n' + marker))
PY
nginx -t
systemctl reload nginx
check() {
  curl --resolve server.example.invalid:443:127.0.0.1 -fsS "https://server.example.invalid$1"
}
for attempt in {1..8}; do
  if check /freedom/health | grep -F '"inviteRequired":true'; then break; fi
  sleep 1
done
check /freedom/health | grep -F '"inviteRequired":true'
check /freedom/console/ | grep -F '<title>'
check /freedom/ | grep -F '<title>'
check /link | grep -F '<title>'
trap - ERR
