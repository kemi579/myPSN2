#!/usr/bin/env bash
# Stage, brand, and build the myPSN2 native Sign In title (eboot.bin).
#
# `vendor/` is never modified. The upstream client-native copy is cloned into the
# ignored build/ directory, branded with this network's hostname and title
# identity, given freshly generated assets, and built there.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
stage="$root/build/client-native"
host=${MYPSN2_HOST:-}
title_id=${MYPSN2_TITLE_ID:-PPSA93939}
title_name=${MYPSN2_TITLE_NAME:-myPSN2 Sign In}
organization=${MYPSN2_ORGANIZATION:-MYPSN2NETWORK000}
content_version=${MYPSN2_CONTENT_VERSION:-01.000.000}
format=${1:-Ffpfsc}
case "$format" in
    Folder) target=app ;;
    Ffpkg) target=ffpkg ;;
    Ffpfsc) target=ffpfsc ;;
    All) target=packages ;;
    *) echo "usage: stage-title.sh [Folder|Ffpkg|Ffpfsc|All]" >&2; exit 2 ;;
esac

[[ -n $host ]] || {
    echo "stage-title: set MYPSN2_HOST to the console-facing DNS name" >&2
    exit 2
}

mkdir -p "$root/build"
rm -rf -- "$stage"
cp -a "$root/vendor/freedom-network/client-native" "$stage"
# The public Freedom snapshot omitted three boilerplate build inputs. Restore
# the exact matching GPL-3.0-or-later files from the pinned public source;
# see tools/console/native/README.md. Keep vendor/ itself untouched.
mkdir -p "$stage/tooling/native/runtime"
cp "$root/tools/console/native/app-symbols.map" "$stage/tooling/native/app-symbols.map"
cp "$root/tools/console/native/runtime/api-surface.txt" "$stage/tooling/native/runtime/api-surface.txt"
cp "$root/tools/console/native/runtime/imports.txt" "$stage/tooling/native/runtime/imports.txt"
# The copy carries upstream's own ignore rules; they are harmless here.
rm -f "$stage/.gitignore"

python3 "$root/tools/console/brand.py" --root "$stage" \
    --host "$host" --title-id "$title_id" --title-name "$title_name" \
    --organization "$organization" --content-version "$content_version"

MYPSN2_STAGE="$stage" bash "$root/tools/console/prepare-assets.sh"

# Keep the upstream Makefile entry points for parity with its own workflow.
make -C "$stage" "$target"

echo
echo "title folder : $stage/dist/$title_id"
if [[ $target == ffpfsc || $target == packages ]]; then
    echo "ffpfsc image : $stage/dist/$title_id.ffpfsc"
fi
if [[ $target == ffpkg || $target == packages ]]; then
    echo "ffpkg image  : $stage/dist/$title_id.ffpkg"
fi
