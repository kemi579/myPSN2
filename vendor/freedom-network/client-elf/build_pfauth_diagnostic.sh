#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
sdk="${PS5_PAYLOAD_SDK:-/opt/ps5-payload-sdk}"
for mode in apply restore; do
    flag=()
    if [[ "$mode" == restore ]]; then flag=(-DFREEDOM_RESTORE_PFAUTH=1); fi
    zig cc -target x86_64-linux-none -U__linux__ -D__FreeBSD__=11 -D__PS5__ \
        "${flag[@]}" -isystem "$sdk/target/include" -march=znver2 -fPIC \
        -fno-stack-protector -fno-plt -O2 -std=c11 -Wall -Wextra -Werror \
        -c "$root/client-elf/freedom_pfauth_diagnostic.c" \
        -o "$root/build/freedom_pfauth_${mode}.o"
    zig ld.lld --no-dependent-libraries --eh-frame-hdr --gc-sections \
        -pie --hash-style=gnu -z max-page-size=0x4000 -T "$sdk/ldscripts/elf_x86_64.x" \
        "$root/build/freedom_pfauth_${mode}.o" "$sdk/target/lib/crt1.o" \
        -L "$sdk/target/lib" --start-group "$sdk/target/lib/libc.a" --end-group \
        -lkernel_web -lSceLibcInternal -o "$root/build/freedom_pfauth_${mode}.elf"
done
