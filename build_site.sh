#!/bin/sh
# Turn firmware built for nerves_system_unkernel into the directory a page
# serves: the machine (nerves-vm.js, the board, the terminal, the unkernel
# SDK and the system's loader), the disk image with its snapshot, and delta
# updates between the firmware versions.
#
# Usage:
#   ./build_site.sh [--no-snapshot] [--mem MiB] <system> <out> <base.fw> [other.fw ...]
#
#   <system>   a checkout of nerves_system_unkernel, the one the firmware was
#              built with: the firmware project's deps/nerves_system_unkernel.
#              Its priv/host has the boot loader and names the unkernel SDK
#              that matches the kernel in the firmware.
#   <out>      the directory to fill. firmware/, updates/ and unkernel/ in it
#              are replaced, as are the files copied here; anything else
#              (a page of the site's own) stays.
#   <base.fw>  the firmware in the disk image. With more firmware files, a
#              delta is made from every one to every other (updates/).
#
# Needs fwup, Node.js 24 or later with npm, and for the deltas elixir,
# xdelta3, zip and unzip (tools/make_deltas.exs).
set -eu

here=$(cd "$(dirname "$0")" && pwd)
image_opts=""
while [ $# -gt 0 ]; do
  case "$1" in
    --no-snapshot) image_opts="$image_opts --no-snapshot"; shift ;;
    --mem) image_opts="$image_opts --mem $2"; shift 2 ;;
    *) break ;;
  esac
done
if [ $# -lt 3 ]; then
  echo "usage: build_site.sh [--no-snapshot] [--mem MiB] <nerves_system_unkernel checkout> <out dir> <base.fw> [other.fw ...]" >&2
  exit 1
fi
system=$1
out=$2
shift 2
[ -f "$system/priv/host/nerves-loader.mjs" ] || { echo "build_site.sh: $system is not a nerves_system_unkernel checkout" >&2; exit 1; }
mkdir -p "$out"
out=$(cd "$out" && pwd)

# The system's host tools, with the SDK its package.json pins, in a directory
# of their own (the checkout stays as it is).
host=$(mktemp -d)
trap 'rm -rf "$host"' EXIT
cp "$system"/priv/host/*.mjs "$system"/priv/host/package.json "$host/"
if [ -f "$system/priv/host/package-lock.json" ]; then
  cp "$system/priv/host/package-lock.json" "$host/"
  (cd "$host" && npm ci --no-audit --no-fund --silent)
else
  (cd "$host" && npm install --no-audit --no-fund --silent)
fi

# The kernel needs WebAssembly JSPI, which Node has behind a flag before 25.
node_flags=""
if ! node -e 'process.exit(typeof WebAssembly.Suspending == "function" ? 0 : 1)'; then
  node_flags="--experimental-wasm-jspi"
  node $node_flags -e 'process.exit(typeof WebAssembly.Suspending == "function" ? 0 : 1)' ||
    { echo "build_site.sh: this Node.js has no WebAssembly JSPI (24 or later has)" >&2; exit 1; }
fi

echo "== Disk image and snapshot: $1"
# shellcheck disable=SC2086
node $node_flags "$here/tools/make_image.mjs" --host "$host" --out "$out" $image_opts "$1"

rm -rf "$out/updates"
if [ $# -gt 1 ]; then
  echo "== Delta updates"
  elixir "$here/tools/make_deltas.exs" --out "$out/updates" "$@"
fi

echo "== The machine"
sdk="$host/node_modules/unkernel/dist"
rm -rf "$out/unkernel"
mkdir -p "$out/unkernel/_chunks"
cp "$sdk/web.mjs" "$out/unkernel/"
# what web.mjs imports: the core, and two small modules only Vulkan loads
for f in core.mjs vk-host.mjs vk-shader.mjs; do
  cp "$sdk/_chunks/$f" "$out/unkernel/_chunks/"
done
cp "$host/nerves-loader.mjs" "$host/extents.mjs" "$out/"
cp "$here/nerves-vm.js" "$here/index.html" "$here/board.js" "$here/term.js" "$out/"
chmod 644 "$out"/*.js "$out"/*.mjs "$out"/*.html "$out"/unkernel/*.mjs "$out"/unkernel/_chunks/*.mjs
{
  echo "jsnerves $(git -C "$here" rev-parse --short HEAD 2>/dev/null || echo unknown)"
  echo "nerves_system_unkernel $(cat "$system/VERSION")"
  echo "unkernel SDK $(node -p "require('$host/node_modules/unkernel/package.json').version")"
  echo "disk image $(node -p "require('$out/firmware.json').image.split('/').pop()") (firmware $(node -p "require('$out/firmware.json').version"))"
} > "$out/VERSION"
echo "wrote $(du -sh "$out" | cut -f1) to $out"
cat "$out/VERSION"
