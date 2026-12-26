#!/bin/sh
set -eu
cd -P "$(dirname "$0")"
src="$HOME/Developer/termgba-mgba"
rev=$(node --input-type=module -e 'import {expectedBuild} from "./native/compat.mjs"; console.log(expectedBuild.revision)')
if [ ! -d "$src" ]; then
  git clone --depth=1 --revision="$rev" https://github.com/libretro/mgba.git "$src"
fi
if [ "$(git -C "$src" rev-parse HEAD)" != "$rev" ]; then
  echo "Expected mGBA $rev at $src. Leaving existing checkout alone." >&2
  exit 1
fi
mkdir -p .native
stage=$(mktemp -d "$PWD/.native/build.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
node native/build.mjs "$src" "$stage" "$PWD/.native"
target="$stage/bridge.dylib"
probe="$stage/legacy-owner"
cc -std=c11 -O2 -Wall -Wextra -Werror storage/legacy-owner.c -o "$probe"
cc -std=c11 -dynamiclib -O3 -Wall -Wextra -Werror -I"$stage" -I"$stage/src/src/platform/libretro" \
  bridge.c sound.c "$stage/mgba_libretro.a" -framework CoreFoundation \
  -framework AudioToolbox -framework AudioUnit -o "$target"
node --experimental-ffi --input-type=module -e 'import {nativeBuild} from "./mgba.mjs"; nativeBuild(process.argv[1])' "$target"
# Older processes may still have their original library mapped.
mv -f "$probe" .native/legacy-owner
mv -f "$target" .native/bridge.dylib
