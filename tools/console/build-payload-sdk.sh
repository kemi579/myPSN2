#!/usr/bin/env bash
# Build the pinned public PS5 payload SDK and inspect its 14.40 CRT profile.
#
# This is a toolchain check, not a hardware compatibility test. In particular,
# it does not port the firmware-specific patches in freedom-network/client-elf.
#
# usage: build-payload-sdk.sh [install-dir] [source-dir] [verify-dir]
# environment: PS5_SDK_COMMIT (full 40-digit commit), LLVM_CONFIG, BUILD_JOBS
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
commit=${PS5_SDK_COMMIT:-dfcd88c5b30c6afd60a8ee771e46fef23e6a6aa0}
if [[ ! $commit =~ ^[0-9a-f]{40}$ ]]; then
    echo "build-payload-sdk: PS5_SDK_COMMIT must be a full 40-digit commit" >&2
    exit 2
fi

abspath() {
    case $1 in
        /*) printf '%s\n' "$1" ;;
        *) printf '%s/%s\n' "$root" "$1" ;;
    esac
}

install_dir=$(abspath "${1:-build/payload-sdk}")
source_dir=$(abspath "${2:-build/payload-sdk-src}")
verify_dir=$(abspath "${3:-build/payload-sdk-verify}")
for directory in "$install_dir" "$source_dir" "$verify_dir"; do
    if [[ $directory == / || $directory == "$root" ]]; then
        echo "build-payload-sdk: refusing unsafe output directory: $directory" >&2
        exit 2
    fi
    if [[ -e $directory && ! -d $directory ]]; then
        echo "build-payload-sdk: output path is not a directory: $directory" >&2
        exit 2
    fi
    if [[ -d $directory ]] && [[ -n $(find "$directory" -mindepth 1 -maxdepth 1 -print -quit) ]]; then
        echo "build-payload-sdk: output directory must be empty: $directory" >&2
        exit 2
    fi
done

for command in git make python3; do
    command -v "$command" >/dev/null || {
        echo "build-payload-sdk: missing required command: $command" >&2
        exit 2
    }
done

# The SDK's makefiles select LLVM through llvm-config. Prefer the version used
# by the native title and by the public 14.40 build examples; an explicit
# LLVM_CONFIG remains supported for other host toolchains.
if [[ -z ${LLVM_CONFIG:-} ]]; then
    for candidate in llvm-config-18 llvm-config; do
        if command -v "$candidate" >/dev/null 2>&1; then
            LLVM_CONFIG=$candidate
            break
        fi
    done
fi
if [[ -z ${LLVM_CONFIG:-} ]]; then
    echo "build-payload-sdk: install LLVM 18 (llvm-config-18) or set LLVM_CONFIG" >&2
    exit 2
fi

# prospero-llvm-config applies readlink -f to LLVM_CONFIG after make changes
# directory. A bare command name would therefore become a nonexistent relative
# path, so resolve and export an absolute executable path for the SDK wrappers.
if [[ $LLVM_CONFIG == /* ]]; then
    llvm_config_path=$LLVM_CONFIG
else
    llvm_config_path=$(command -v "$LLVM_CONFIG") || {
        echo "build-payload-sdk: cannot resolve LLVM_CONFIG=$LLVM_CONFIG" >&2
        exit 2
    }
    if [[ $llvm_config_path != /* ]]; then
        llvm_config_path=$(cd -- "$(dirname -- "$llvm_config_path")" && pwd -P)/$(basename -- "$llvm_config_path")
    fi
fi
if [[ ! -x $llvm_config_path ]]; then
    echo "build-payload-sdk: LLVM_CONFIG is not executable: $llvm_config_path" >&2
    exit 2
fi
export LLVM_CONFIG=$llvm_config_path
llvm_bindir=$("$LLVM_CONFIG" --bindir)
for tool in clang llvm-ar ld.lld llvm-objdump llvm-nm; do
    [[ -x $llvm_bindir/$tool ]] || {
        echo "build-payload-sdk: missing $llvm_bindir/$tool" >&2
        exit 2
    }
done
objdump=$llvm_bindir/llvm-objdump
nm=$llvm_bindir/llvm-nm

mkdir -p "$install_dir" "$source_dir" "$verify_dir"

# Fetch exactly the reviewed commit. A shallow fetch by full hash works even
# when the commit is not the current branch tip.
git -C "$source_dir" init -q
git -C "$source_dir" fetch --depth 1 \
    https://github.com/ps5-payload-dev/sdk.git "$commit"
git -C "$source_dir" checkout --detach FETCH_HEAD
actual_commit=$(git -C "$source_dir" rev-parse HEAD)
[[ $actual_commit == "$commit" ]] || {
    echo "build-payload-sdk: fetched $actual_commit instead of $commit" >&2
    exit 1
}

# Check the source profile before compiling. The values remain in the upstream
# SDK; this script does not copy them into the native title or ShadowMount+.
grep -Eq '^[[:space:]]*case[[:space:]]+0x14400000:' "$source_dir/crt/kernel.c" || {
    echo "build-payload-sdk: pinned SDK has no 0x14400000 CRT case" >&2
    exit 1
}

# Clean the components that have a clean target. The upstream host/Makefile
# intentionally has no clean target, so a top-level `make clean` would fail.
for component in crt sce_stubs libc libufs include; do
    make -C "$source_dir/$component" clean
done
make -C "$source_dir" -j"${BUILD_JOBS:-2}" install DESTDIR="$install_dir"

[[ -x $install_dir/bin/prospero-clang ]] || {
    echo "build-payload-sdk: installed SDK has no prospero-clang" >&2
    exit 1
}
[[ -f $install_dir/target/lib/crt1.o ]] || {
    echo "build-payload-sdk: installed SDK has no target/lib/crt1.o" >&2
    exit 1
}
cmp "$source_dir/crt/crt1.o" "$install_dir/target/lib/crt1.o"

# Link a real payload ELF with the installed CRT. This catches a source-only
# edit that was not actually included in the installed SDK.
make -C "$source_dir/samples/hello_world" clean all PS5_PAYLOAD_SDK="$install_dir"
cp "$source_dir/crt/crt1.o" "$verify_dir/crt1.o"
cp "$source_dir/samples/hello_world/hello_world.elf" "$verify_dir/hello_world.elf"
"$objdump" -d "$verify_dir/crt1.o" > "$verify_dir/crt1.o.disasm.txt"
"$objdump" -d "$verify_dir/hello_world.elf" > "$verify_dir/hello_world.elf.disasm.txt"
# Keep the symbol listing instead of piping llvm-nm into grep -q. With
# pipefail, grep can close the pipe early and make llvm-nm fail on write.
"$nm" "$verify_dir/crt1.o" > "$verify_dir/crt1.o.nm.txt"
grep -q '__kernel_init' "$verify_dir/crt1.o.nm.txt"

for binary in crt1.o hello_world.elf; do
    if ! grep -Eq '0x14400000|14400000' "$verify_dir/$binary.disasm.txt"; then
        echo "build-payload-sdk: 0x14400000 was not found in $binary disassembly" >&2
        exit 1
    fi
done

cat > "$verify_dir/report.txt" <<EOF
sdk_commit=$actual_commit
firmware_case=0x14400000
crt1_object=crt1.o
linked_sample_elf=hello_world.elf
hardware_test=not_run
resident_patch_profile=13.60-only; see docs/CONSOLE.md
EOF
(
    cd "$verify_dir"
    sha256sum crt1.o hello_world.elf > SHA256SUMS
)

printf 'SDK installed: %s\n' "$install_dir"
printf 'Verification:  %s\n' "$verify_dir"
printf 'Commit:        %s\n' "$actual_commit"
printf '14.40 CRT case found in crt1.o and linked sample ELF; hardware test not run.\n'
