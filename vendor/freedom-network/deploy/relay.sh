#!/usr/bin/env bash
set -euo pipefail
cd /opt/freedom-v1/app/deploy
test -s /etc/freedom/service.env
if ! command -v turnserver >/dev/null; then
  systemctl mask --runtime coturn.service
  trap 'systemctl unmask --runtime coturn.service' EXIT
  DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l apt-get install -qy --no-remove --no-install-recommends coturn
  systemctl disable coturn.service
  systemctl unmask --runtime coturn.service
  trap - EXIT
fi
if systemctl is-active --quiet coturn.service; then
  echo 'A system-wide TURN service is already active.'
  exit 1
fi
umask 077
python3 - <<'PY'
from pathlib import Path
env = dict(line.split('=',1) for line in Path('/etc/freedom/service.env').read_text().splitlines())
secret = env['FREEDOM_TURN_SECRET']
assert len(secret) >= 32
Path('/etc/freedom/turnserver.conf').write_text(Path('turnserver.conf.in').read_text().replace('@TURN_SECRET@',secret))
PY
chown root:turnserver /etc/freedom/turnserver.conf
chmod 0640 /etc/freedom/turnserver.conf
install -m 0644 freedom-turn.service /etc/systemd/system/freedom-turn.service
systemctl daemon-reload
systemctl restart freedom-turn.service
systemctl is-active freedom-turn.service
