#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
sdk="${PS5_PAYLOAD_SDK:-/opt/ps5-payload-sdk}"
out="$root/build"
mkdir -p "$out"
python3 "$root/client-elf/gen_tls_roots.py" "$out"
voice_presence="${FREEDOM_VOICE_PRESENCE:-0}"
party_audio="${FREEDOM_PARTY_AUDIO:-0}"
# myPSN2: PartyLink audio-cave probe driver instead of the echo worker
# (party_cave/, MIT). Default 0 = upstream echo worker. See
# freedom_voice_party_cave.c and docs/PORT-14.40.md.
party_cave="${FREEDOM_PARTY_AUDIO_CAVE:-0}"
[[ "$voice_presence" == 0 || "$voice_presence" == 1 ]] || {
    echo 'FREEDOM_VOICE_PRESENCE must be 0 or 1' >&2; exit 2;
}
[[ "$party_audio" == 0 || "$party_audio" == 1 ]] || {
    echo 'FREEDOM_PARTY_AUDIO must be 0 or 1' >&2; exit 2;
}
[[ "$party_cave" == 0 || "$party_cave" == 1 ]] || {
    echo 'FREEDOM_PARTY_AUDIO_CAVE must be 0 or 1' >&2; exit 2;
}
[[ "$party_cave" == 0 || "$party_audio" == 1 ]] || {
    echo 'FREEDOM_PARTY_AUDIO_CAVE requires FREEDOM_PARTY_AUDIO=1' >&2; exit 2;
}
# myPSN2: experimental 14.40 port candidate (default off = upstream 13.60-only
# build). See freedom_fw.h and the myPSN2 repository's docs/PORT-14.40.md.
fw1440="${FREEDOM_ALLOW_FW_1440:-0}"
[[ "$fw1440" == 0 || "$fw1440" == 1 ]] || {
    echo 'FREEDOM_ALLOW_FW_1440 must be 0 or 1' >&2; exit 2;
}
# myPSN2: pre-activation builds (external activator owns auth.dat on the
# console; see auth_dat.h). Default 0 = upstream template required.
skip_auth="${FREEDOM_SKIP_AUTH_DAT:-0}"
[[ "$skip_auth" == 0 || "$skip_auth" == 1 ]] || {
    echo 'FREEDOM_SKIP_AUTH_DAT must be 0 or 1' >&2; exit 2;
}
[[ "$party_audio" == 0 || "$voice_presence" == 1 ]] || {
    echo 'FREEDOM_PARTY_AUDIO requires FREEDOM_VOICE_PRESENCE=1' >&2; exit 2;
}
name="freedom_community_candidate.elf"
if [[ "$voice_presence" == 1 ]]; then name="freedom_community_voice_candidate.elf"; fi
if [[ "$party_audio" == 1 ]]; then name="freedom_community_audio_candidate.elf"; fi
if [[ "$party_cave" == 1 ]]; then name="freedom_community_audiocave_candidate.elf"; fi
if [[ "$fw1440" == 1 ]]; then name="${name%.elf}_fw1440.elf"; fi
if [[ "$skip_auth" == 1 ]]; then name="${name%.elf}_preact.elf"; fi

common=(-target x86_64-linux-none -U__linux__ -D__FreeBSD__=11 -D__PS5__
        -DFREEDOM_TLS_VERIFY_BYPASS=0 -DFREEDOM_TLS_PROBE_ONLY=0
        -DFREEDOM_TLS_CTX_MODE=1 -DFREEDOM_HERMES_URL_PATCH=1
        -DFREEDOM_PUSH2_URL_PATCH=0 -DFREEDOM_PUSH2_ELIGIBILITY_PATCH=0
        -DFREEDOM_VOICE_PRESENCE="$voice_presence" -DFREEDOM_PARTY_AUDIO="$party_audio" -DFREEDOM_PARTY_AUDIO_CAVE="$party_cave" -DFREEDOM_ALLOW_FW_1440="$fw1440" -DFREEDOM_SKIP_AUTH_DAT="$skip_auth"
        -isystem "$sdk/target/include" -march=znver2 -fPIC -fno-stack-protector
        -fno-plt -ffunction-sections -fdata-sections -O2 -std=c11
        -Wall -Wextra -Werror)

zig cc "${common[@]}" -c "$root/client-elf/freedom_community.c" -o "$out/freedom_community.o"
zig cc "${common[@]}" -c "$root/client-elf/push_relay_http.c" -o "$out/freedom_community_http.o"
zig cc "${common[@]}" -c "$root/client-elf/push_relay_parse.c" -o "$out/freedom_community_parse.o"
zig cc "${common[@]}" -c "$root/client-elf/freedom_ws_handshake.c" -o "$out/freedom_community_ws_handshake.o"
zig cc "${common[@]}" -c "$root/client-elf/freedom_ws_frame.c" -o "$out/freedom_community_ws_frame.o"
zig cc "${common[@]}" -c "$root/client-elf/freedom_voice_wss.c" -o "$out/freedom_community_wss.o"
zig cc "${common[@]}" -c "$root/client-elf/freedom_voice_packet.c" -o "$out/freedom_community_voice_packet.o"
zig cc "${common[@]}" -c "$root/client-elf/freedom_voice_presence.c" -o "$out/freedom_community_presence.o"
zig cc "${common[@]}" -c "$root/client-elf/freedom_login_launch.c" -o "$out/freedom_login_launch.o"
audio_objects=()
if [[ "$party_audio" == 1 && "$party_cave" == 1 ]]; then
    # PartyLink cave blob: freestanding, position-independent, entry at 0,
    # no unresolved symbols and no relocations (same checks upstream uses).
    cave_dir="$root/client-elf/party_cave"
    cave_obj="$out/audio_cave.o"
    cave_elf="$out/audio_cave.elf"
    cave_bin="$out/audio_cave.bin"
    zig cc -target x86_64-linux-none -march=znver2 -std=gnu11 -O2 -fPIC \
        -fno-plt -fno-stack-protector -ffreestanding -fno-jump-tables \
        -fno-builtin -Wall -Wextra -Werror -I"$cave_dir" \
        -c "$cave_dir/audio_cave.c" -o "$cave_obj"
    if nm -u "$cave_obj" | grep -q .; then
        echo 'Audio cave object has unresolved symbols' >&2
        nm -u "$cave_obj" >&2
        exit 1
    fi
    zig ld.lld -nostdlib -static -T "$cave_dir/audio_cave.ld" \
        -o "$cave_elf" "$cave_obj"
    if ! nm "$cave_elf" | grep -q '^0000000000000000 T audio_cave_entry$'; then
        echo 'audio_cave_entry is not at offset 0' >&2
        nm "$cave_elf" >&2
        exit 1
    fi
    if readelf -rW "$cave_elf" | grep -q 'R_X86_64'; then
        echo 'Audio cave ELF contains relocations' >&2
        exit 1
    fi
    zig objcopy -O binary --only-section=.text "$cave_elf" "$cave_bin"
    cave_size="$(stat -c %s "$cave_bin")"
    if (( cave_size == 0 )); then
        echo 'Audio cave blob is empty' >&2; exit 1
    fi
    { echo '/* Generated by build_community.sh from party_cave/audio_cave.bin; do not edit. */'
      xxd -i -n g_audio_cave_bin "$cave_bin"; } \
        > "$cave_dir/audio_cave_bin.h"
    # gnu11: the SDK's FreeBSD headers hide POSIX declarations under -std=c11.
    zig cc "${common[@]}" -std=gnu11 -c "$root/client-elf/freedom_voice_party_cave.c" \
        -o "$out/freedom_community_party_cave.o"
    zig cc "${common[@]}" -std=gnu11 -c "$root/client-elf/party_cave/ps5_pt.c" \
        -o "$out/freedom_community_ps5_pt.o"
    zig cc "${common[@]}" -c "$root/client-elf/freedom_voice_pcm.c" \
        -o "$out/freedom_community_voice_pcm.o"
    audio_objects=("$out/freedom_community_party_cave.o" "$out/freedom_community_ps5_pt.o" "$out/freedom_community_voice_pcm.o")
elif [[ "$party_audio" == 1 ]]; then
    worker_obj="$out/party_voice_full_duplex_worker.o"
    worker_bin="$out/party_voice_full_duplex_worker.bin"
    zig cc -target x86_64-linux-none -march=znver2 -g0 -c \
        "$root/client-elf/party_voice_full_duplex_worker.S" -o "$worker_obj"
    if readelf -rW "$worker_obj" | grep -q 'R_X86_64'; then
        echo 'Party audio worker contains relocations' >&2; exit 1
    fi
    zig objcopy -O binary --only-section=.text.freedom_party_voice_full_duplex_worker \
        "$worker_obj" "$worker_bin"
    worker_size="$(stat -c %s "$worker_bin")"
    if (( worker_size == 0 || worker_size > 0xC00 )); then
        echo "Invalid PartyDaemon worker size: $worker_size" >&2; exit 1
    fi
    { echo '/* Generated by build_community.sh; do not edit. */'
      xxd -i -n party_voice_full_duplex_worker "$worker_bin"; } \
        > "$root/client-elf/party_voice_full_duplex_worker_data.h"
    zig cc "${common[@]}" -c "$root/client-elf/freedom_voice_party_audio.c" \
        -o "$out/freedom_community_party_audio.o"
    zig cc "${common[@]}" -c "$root/client-elf/freedom_voice_pcm.c" \
        -o "$out/freedom_community_voice_pcm.o"
    audio_objects=("$out/freedom_community_party_audio.o" "$out/freedom_community_voice_pcm.o")
fi
zig ld.lld --no-dependent-libraries --eh-frame-hdr --gc-sections \
    -pie --hash-style=gnu -z max-page-size=0x4000 \
    -T "$sdk/ldscripts/elf_x86_64.x" \
    "$out/freedom_community.o" "$out/freedom_community_http.o" "$out/freedom_community_parse.o" \
    "$out/freedom_community_ws_handshake.o" "$out/freedom_community_ws_frame.o" \
    "$out/freedom_community_wss.o" "$out/freedom_community_voice_packet.o" "$out/freedom_community_presence.o" \
    "$out/freedom_login_launch.o" "${audio_objects[@]}" \
    "$sdk/target/lib/crt1.o" -L "$sdk/target/lib" \
    --start-group "$sdk/target/lib/libc.a" -ldl --end-group \
    -lkernel_web -lSceLibcInternal -lSceUserService -lSceRegMgr \
    -lSceSystemService -lSceNet -lSceSsl -lSceHttp -lpthread \
    -o "$out/$name"
file "$out/$name"
