#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export PS5_PAYLOAD_SDK="${PS5_PAYLOAD_SDK:-/opt/ps5-payload-sdk}"
mkdir -p build
case "${1:-friends}" in
  friends) output=build/Freedom-Friends.elf; flags=() ;;
  login) output=build/Freedom-Login.elf; flags=(-DFREEDOM_OPEN_LOGIN) ;;
  *) echo "Usage: $0 [friends|login]" >&2; exit 2 ;;
esac
"$PS5_PAYLOAD_SDK/bin/prospero-clang" -std=c11 -Wall -Wextra -Werror -Os "${flags[@]}" \
  console/Freedom.c client-elf/freedom_login_launch.c \
  -lSceUserService -lSceSystemService -o "$output"
file "$output"
