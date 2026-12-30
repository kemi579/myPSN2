#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
sdk="${PS5_PAYLOAD_SDK:-/opt/ps5-payload-sdk}"
out="$root/build"
blocks="${PROBE_BLOCKS:-16}"
[[ "$blocks" =~ ^[0-9]+$ ]] && (( blocks >= 1 && blocks <= 24576 )) || {
    echo 'PROBE_BLOCKS must be 1..24576' >&2; exit 2;
}
name="probe_save_native_transfer.elf"
if (( blocks > 16 )); then name="probe_save_native_large_transfer.elf"; fi
mkdir -p "$out"
python3 "$root/client-elf/gen_tls_roots.py" "$out"
common=(-target x86_64-linux-none -U__linux__ -D__FreeBSD__=11 -D__PS5__
        -isystem "$sdk/target/include" -march=znver2 -fPIC
        -fno-stack-protector -fno-plt -ffunction-sections -fdata-sections
        -O2 -std=c11 -Wall -Wextra -Werror -DPROBE_BLOCKS="$blocks")
zig cc "${common[@]}" -c "$root/client-elf/freedom_save_native.c" -o "$out/save_native.o"
zig cc "${common[@]}" -c "$root/client-elf/freedom_sha256.c" -o "$out/save_sha256.o"
zig cc "${common[@]}" -c "$root/client-elf/probe_save_native_transfer.c" -o "$out/save_probe.o"
zig ld.lld --no-dependent-libraries --eh-frame-hdr --gc-sections \
    -pie --hash-style=gnu -z max-page-size=0x4000 \
    -T "$sdk/ldscripts/elf_x86_64.x" \
    "$out/save_probe.o" "$out/save_native.o" "$out/save_sha256.o" \
    "$sdk/target/lib/crt1.o" -L "$sdk/target/lib" \
    --start-group "$sdk/target/lib/libc.a" -ldl --end-group \
    -lkernel_web -lSceLibcInternal -lSceNet -lSceSsl \
    -o "$out/$name"
file "$out/$name"
