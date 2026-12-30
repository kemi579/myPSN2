#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
sdk="${PS5_PAYLOAD_SDK:-/opt/ps5-payload-sdk}"
out="$root/build"
mkdir -p "$out"
zig cc -target x86_64-linux-none -U__linux__ -D__FreeBSD__=11 -D__PS5__ \
  -isystem "$sdk/target/include" -march=znver2 -fPIC -fno-stack-protector \
  -fno-plt -O2 -std=c11 -Wall -Wextra -Werror \
  -c "$root/client-elf/freedom_ime_probe.c" -o "$out/freedom_ime_probe.o"
zig ld.lld --no-dependent-libraries --eh-frame-hdr -pie --hash-style=gnu \
  -z max-page-size=0x4000 -T "$sdk/ldscripts/elf_x86_64.x" \
  "$out/freedom_ime_probe.o" "$sdk/target/lib/crt1.o" \
  -L "$sdk/target/lib" --start-group "$sdk/target/lib/libc.a" -ldl --end-group \
  -lkernel_web -lSceLibcInternal -lSceUserService -lSceImeDialog \
  -o "$out/freedom_ime_probe.elf"
file "$out/freedom_ime_probe.elf"
