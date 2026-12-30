#!/usr/bin/env bash
# Generate every presentation asset the native Sign In title needs.
#
# The sanitized upstream snapshot ships no sce_sys/icon0.png and no
# client-native/assets/ because those were developer-owned artwork. myPSN2 draws
# its own original frames and atlas, so the title builds from a clean checkout.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
stage=${MYPSN2_STAGE:-$root/build/client-native}
frames=${MYPSN2_FRAMES:-$root/build/console-frames}
font=${MYPSN2_FONT:-}
network_name=${MYPSN2_NETWORK_NAME:-myPSN2}

if [[ -z $font ]]; then
    for candidate in \
        /usr/share/fonts/truetype/dejavu/DejaVuSans.ttf \
        /usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf \
        /usr/share/fonts/TTF/DejaVuSans.ttf; do
        if [[ -f $candidate ]]; then font=$candidate; break; fi
    done
fi
[[ -n $font && -f $font ]] || {
    echo "prepare-assets: no font found; set MYPSN2_FONT to a TTF you may redistribute" >&2
    exit 2
}

python3 -c 'import PIL' >/dev/null 2>&1 || {
    echo "prepare-assets: Pillow is required (python3 -m pip install pillow)" >&2
    exit 2
}

python3 "$root/tools/console/make_screens.py" \
    --font "$font" --network-name "$network_name" --output-directory "$frames"
python3 "$root/tools/console/make_login_surface.py" \
    --source-directory "$frames" --output-directory "$stage/assets"
python3 "$root/tools/console/make_font_atlas.py" \
    --font "$font" --output "$stage/assets/font.bin"
python3 "$root/tools/console/make_icon.py" \
    --font "$font" --label "$network_name" --output "$stage/sce_sys/icon0.png"

bash "$stage/tools/validate-assets.sh" "$stage/sce_sys"
printf 'assets ready: %s\n' "$stage"
