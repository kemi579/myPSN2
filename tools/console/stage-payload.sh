#!/usr/bin/env bash
# Stage, brand, and build the myPSN2 resident payload (freedom_community ELF).
#
# Blocked on one private input by design: the opaque activation template that
# upstream removed. `client-elf/auth_dat.h` stops compilation unless a reviewed
# `auth_dat.private.h` defining the `auth_dat` byte array sits next to it. This
# script never fabricates that array; it takes it from $PS5_AUTH_DAT_PRIVATE_H or
# .offact-templates/auth_dat.private.h and fails loudly when neither is present.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
# build_community.sh expects to live at <upstream-root>/client-elf/ and writes
# to <upstream-root>/build/. Mirror that layout instead of changing upstream.
stage="$root/build/payload"
component="$stage/client-elf"
host=${MYPSN2_HOST:-}
host_ip=${MYPSN2_HOST_IP:-192.0.2.100}
title_id=${MYPSN2_TITLE_ID:-PPSA93939}
sdk=${PS5_PAYLOAD_SDK:-/opt/ps5-payload-sdk}

[[ -n $host ]] || { echo "stage-payload: set MYPSN2_HOST" >&2; exit 2; }

private=${PS5_AUTH_DAT_PRIVATE_H:-}
skip_auth=${FREEDOM_SKIP_AUTH_DAT:-0}
if [[ $skip_auth == 1 ]]; then
    # Pre-activation build: an external activator owns auth.dat on the
    # console. No template is required or staged; a supplied one is ignored
    # so it can never be written to the console by accident.
    private=""
else
    if [[ -z $private ]]; then
        for candidate in "$root/.offact-templates/auth_dat.private.h" \
                         "$root/auth_dat.private.h"; do
            [[ -f $candidate ]] && { private=$candidate; break; }
        done
    fi
    [[ -n $private && -f $private ]] || {
        echo "stage-payload: missing activation template." >&2
        echo "  Provide PS5_AUTH_DAT_PRIVATE_H or .offact-templates/auth_dat.private.h" >&2
        echo "  defining 'static const unsigned char auth_dat[] = { ... };'." >&2
        echo "  Upstream removed this input deliberately; it cannot be invented." >&2
        echo "  Or set FREEDOM_SKIP_AUTH_DAT=1 after pre-activating the user externally." >&2
        exit 3
    }
fi

command -v zig >/dev/null || {
    echo "stage-payload: zig is required (https://ziglang.org/download/)" >&2
    exit 2
}
[[ -d $sdk/target/lib ]] || {
    echo "stage-payload: PS5 payload SDK not found at $sdk (set PS5_PAYLOAD_SDK)" >&2
    exit 2
}

mkdir -p "$stage"
rm -rf -- "$component" "$stage/build"
cp -a "$root/vendor/freedom-network/client-elf" "$component"
rm -f "$component/.gitignore"
[[ -z $private ]] || cp "$private" "$component/auth_dat.private.h"

python3 "$root/tools/console/brand.py" --root "$component" \
    --host "$host" --host-ip "$host_ip" --title-id "$title_id"

PS5_PAYLOAD_SDK="$sdk" \
FREEDOM_VOICE_PRESENCE=${FREEDOM_VOICE_PRESENCE:-0} \
FREEDOM_PARTY_AUDIO=${FREEDOM_PARTY_AUDIO:-0} \
FREEDOM_PARTY_AUDIO_CAVE=${FREEDOM_PARTY_AUDIO_CAVE:-0} \
FREEDOM_ALLOW_FW_1440=${FREEDOM_ALLOW_FW_1440:-0} \
FREEDOM_SKIP_AUTH_DAT="$skip_auth" \
    bash "$component/build_community.sh"

echo
echo "payload: $stage/build/"*.elf
