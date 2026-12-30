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
# The public zlib mirror has occasionally returned an incomplete response.
# Keep the vendor snapshot untouched, but use madler's official GitHub release
# archive in this disposable staging copy and verify every download attempt.
python3 - "$stage/tools/setup-native-dependencies.sh" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
text = path.read_text(encoding="utf-8")
old_url = 'zlib_url="https://zlib.net/fossils/zlib-$zlib_version.tar.gz"'
new_url = 'zlib_url="https://github.com/madler/zlib/releases/download/v$zlib_version/zlib-$zlib_version.tar.gz"'
old_download = '''    if [[ ! -f $zlib_archive ]]; then
        wget -q "$zlib_url" -O "$zlib_archive.download"
        mv "$zlib_archive.download" "$zlib_archive"
    fi'''
new_download = '''    if [[ ! -f $zlib_archive ]]; then
        for attempt in 1 2 3 4 5; do
            rm -f -- "$zlib_archive.download"
            if wget -q --timeout=60 --tries=1 "$zlib_url" -O "$zlib_archive.download" &&
                printf '%s  %s\\n' "$zlib_hash" "$zlib_archive.download" |
                    sha256sum --check --strict >/dev/null 2>&1; then
                mv "$zlib_archive.download" "$zlib_archive"
                break
            fi
            if [[ $attempt -eq 5 ]]; then
                echo "failed to fetch verified zlib $zlib_version" >&2
                exit 2
            fi
            sleep "$attempt"
        done
    fi'''
if old_url not in text or old_download not in text:
    raise SystemExit("native dependency script does not match the expected staging input")
path.write_text(text.replace(old_url, new_url).replace(old_download, new_download), encoding="utf-8")
PY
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
