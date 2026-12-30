#!/usr/bin/env bash
# Build only. Receive-only LAN diagnostic; never deploys or runs a payload.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
sdk="${PS5_PAYLOAD_SDK:-/opt/ps5-payload-sdk}"
out="$root/build"
name="${1:-freedom_voice_tcp_playback_probe.elf}"
mkdir -p "$out"
common=(-target x86_64-linux-none -U__linux__ -D__FreeBSD__=11 -D__PS5__
        -isystem "$sdk/target/include" -march=znver2 -fPIC
        -fno-stack-protector -fno-plt -ffunction-sections -fdata-sections
        -O2 -std=c11 -Wall -Wextra -Werror)
zig cc "${common[@]}" -c "$root/client-elf/freedom_voice_audio.c" \
    -o "$out/freedom_voice_audio.o"
zig cc "${common[@]}" -c "$root/client-elf/freedom_voice_tcp_playback_probe.c" \
    -o "$out/freedom_voice_tcp_playback_probe.o"
zig ld.lld --no-dependent-libraries --eh-frame-hdr --gc-sections \
    -pie --hash-style=gnu -z max-page-size=0x4000 \
    -T "$sdk/ldscripts/elf_x86_64.x" \
    "$out/freedom_voice_audio.o" "$out/freedom_voice_tcp_playback_probe.o" \
    "$sdk/target/lib/crt1.o" -L "$sdk/target/lib" \
    --start-group "$sdk/target/lib/libc.a" -ldl --end-group \
    -lkernel_web -lSceLibcInternal -lSceAudioOut -lSceUserService -lSceNet \
    -o "$out/$name"
file "$out/$name"
sha256sum "$out/$name"
