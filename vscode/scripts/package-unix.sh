#!/usr/bin/env bash
# Run npm ci in vscode/ first. Linux targets also require Zig on PATH.
set -euo pipefail
export MELOPITA_BUILD="${MELOPITA_BUILD:-test}"
repo=${1:?Usage: package-unix.sh owner/name platform}
platform=${2:?Specify a VS Code target platform}
case "$platform" in
    darwin-arm64) target=aarch64-apple-darwin; arch=arm64 ;;
    darwin-x64) target=x86_64-apple-darwin; arch=x86_64 ;;
    linux-x64|alpine-x64) target=x86_64-unknown-linux-musl; arch=x86_64; machine=x86-64 ;;
    linux-arm64|alpine-arm64) target=aarch64-unknown-linux-musl; arch=aarch64; machine=aarch64 ;;
    linux-armhf) target=armv7-unknown-linux-musleabihf; arch=arm; machine="ARM, EABI5" ;;
    *) echo "Unsupported target: $platform" >&2; exit 1 ;;
esac

cd "$(dirname "$0")/../.."
if [[ $platform == darwin-* ]]; then
    cargo build --locked --release --target "$target"
else
    # Rust supplies static musl and LLD. Use Zig for SQLite so the same
    # executable works on glibc and Alpine, even when building on a Mac.
    # cc-rs would otherwise add a second, incompatible --target flag.
    linker=$(echo "$target" | tr '[:lower:]-' '[:upper:]_')
    env CRATE_CC_NO_DEFAULTS=1 TARGET_AR="zig ar" \
        TARGET_CC="zig cc -target ${arch}-linux-${target##*-} -O2 -fPIC" \
        "CARGO_TARGET_${linker}_LINKER=rust-lld" cargo build --locked --release --target "$target"
fi
cli="${CARGO_TARGET_DIR:-target}/$target/release/melopita"
mkdir -p vscode/dist
# Do not package anything left behind by a previous build.
stage="$PWD/vscode/bin"
mkdir "$stage"
trap 'rm -rf "$stage"' EXIT
install -m 755 "$cli" "$stage/melopita"
if [[ $platform == darwin-* ]]; then codesign --force --sign - "$stage/melopita"; fi

cd vscode
version=$(node -p "require('./package.json').version")
vsix="dist/melopita-$version-$platform.vsix"
npx --yes @vscode/vsce@4.1.1 package --no-dependencies --allow-star-activation \
    --baseImagesUrl "https://raw.githubusercontent.com/$repo/main/" \
    --baseContentUrl "https://github.com/$repo/blob/main/" \
    --target "$platform" --out "$vsix"

# Check what a user actually receives, including Unix permissions.
unzip -q "$vsix" extension/bin/melopita extension/shell/.zshrc extension.vsixmanifest -d "$stage"
cmp shell/.zshrc "$stage/extension/shell/.zshrc"
grep -q "TargetPlatform=\"$platform\"" "$stage/extension.vsixmanifest"
packed="$stage/extension/bin/melopita"
test -x "$packed"
if [[ $platform == darwin-* ]]; then
    lipo "$packed" -verify_arch "$arch"
    codesign --verify --strict "$packed"
    if [[ $(uname -m) == "$arch" ]]; then "$packed" --version; fi
else
    description=$(file -b "$packed")
    [[ $description == ELF* && $description == *"$machine"* && $description == *static*linked* ]] || {
        echo "Unexpected binary for $platform: $description" >&2
        exit 1
    }
    if [[ $(uname -s) == Linux ]]; then
        if [[ $(uname -m) == "$arch"* ]]; then "$packed" --version
        else "qemu-$arch" "$packed" --version
        fi
    fi
fi
