#!/usr/bin/env bash
set -euo pipefail
systemctl is-active --quiet freedom-turn
ufw allow in on eth0 proto udp to 192.0.2.100 port 3478 comment 'Freedom voice STUN and TURN'
ufw allow in on eth0 proto tcp to 192.0.2.100 port 3478 comment 'Freedom voice TURN TCP'
ufw allow in on eth0 proto udp to 192.0.2.100 port 49160:49259 comment 'Freedom voice relay'
systemctl enable freedom-turn.service
