#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
sdk="${PS5_PAYLOAD_SDK:-/opt/ps5-payload-sdk}"
out="$root/build"
mkdir -p "$out"

src="${1:-$root/client-elf/freedom_probe.c}"
name="${2:-freedom_probe.elf}"
tls_verify_bypass="${FREEDOM_TLS_VERIFY_BYPASS:-0}"
tls_probe_only="${FREEDOM_TLS_PROBE_ONLY:-0}"
tls_ctx_mode="${FREEDOM_TLS_CTX_MODE:-0}"
hermes_url_patch="${FREEDOM_HERMES_URL_PATCH:-0}"
push2_url_patch="${FREEDOM_PUSH2_URL_PATCH:-0}"
push2_eligibility_patch="${FREEDOM_PUSH2_ELIGIBILITY_PATCH:-0}"
[[ "$tls_verify_bypass" == 0 || "$tls_verify_bypass" == 1 ]] || { echo 'FREEDOM_TLS_VERIFY_BYPASS must be 0 or 1' >&2; exit 2; }
[[ "$tls_probe_only" == 0 || "$tls_probe_only" == 1 ]] || { echo 'FREEDOM_TLS_PROBE_ONLY must be 0 or 1' >&2; exit 2; }
[[ "$tls_ctx_mode" == 0 || "$tls_ctx_mode" == 1 || "$tls_ctx_mode" == 2 ]] || { echo 'FREEDOM_TLS_CTX_MODE must be 0, 1, or 2' >&2; exit 2; }
[[ "$hermes_url_patch" == 0 || "$hermes_url_patch" == 1 ]] || { echo 'FREEDOM_HERMES_URL_PATCH must be 0 or 1' >&2; exit 2; }
[[ "$push2_url_patch" == 0 || "$push2_url_patch" == 1 ]] || { echo 'FREEDOM_PUSH2_URL_PATCH must be 0 or 1' >&2; exit 2; }
[[ "$push2_eligibility_patch" == 0 ]] || { echo 'FREEDOM_PUSH2_ELIGIBILITY_PATCH is disabled after the 2026-12-17 console crash' >&2; exit 2; }

common=(-target x86_64-linux-none -U__linux__ -D__FreeBSD__=11 -D__PS5__
        -DFREEDOM_TLS_VERIFY_BYPASS="$tls_verify_bypass" -DFREEDOM_TLS_PROBE_ONLY="$tls_probe_only"
        -DFREEDOM_TLS_CTX_MODE="$tls_ctx_mode"
        -DFREEDOM_HERMES_URL_PATCH="$hermes_url_patch"
        -DFREEDOM_PUSH2_URL_PATCH="$push2_url_patch"
        -DFREEDOM_PUSH2_ELIGIBILITY_PATCH="$push2_eligibility_patch"
        -isystem "$sdk/target/include" -march=znver2 -fPIC -fno-stack-protector
        -fno-plt -ffunction-sections -fdata-sections -O2 -std=c11 -Wall -Wextra -Werror)

zig cc "${common[@]}" -c "$src" -o "$out/main.o"
extra_libs=()
if [[ "$name" == freedom_native_register.elf ]]; then
    extra_libs=(-lSceAppInstUtil)
fi
zig ld.lld --no-dependent-libraries --eh-frame-hdr --gc-sections \
    -pie --hash-style=gnu -z max-page-size=0x4000 \
    -T "$sdk/ldscripts/elf_x86_64.x" \
    "$out/main.o" \
    "$sdk/target/lib/crt1.o" -L "$sdk/target/lib" \
    --start-group "$sdk/target/lib/libc.a" -ldl --end-group \
    -lkernel_web -lSceLibcInternal -lSceUserService -lSceNet "${extra_libs[@]}" \
    -o "$out/$name"

file "$out/$name"
