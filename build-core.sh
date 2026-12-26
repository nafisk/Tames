#!/bin/sh
set -eu
cd -P "$(dirname "$0")"
mkdir -p .native
stage=$(mktemp -d "$PWD/.native/build.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
# Keep audio inspection available even if the emulator build fails.
cc -std=c11 -O2 -Wall -Wextra -Werror audio-probe.c -framework CoreAudio -o "$stage/audio-probe"
mv -f "$stage/audio-probe" .native/audio-probe
cc -std=c11 -O2 -Wall -Wextra -Werror terminal/tty-probe.c -o "$stage/tty-probe"
mv -f "$stage/tty-probe" .native/tty-probe
if [ "${1-}" = --audio-probe ]; then exit 0; fi
src="$HOME/Developer/termgba-mgba"
rev=$(node --input-type=module -e 'import {expectedBuild} from "./native/compat.mjs"; console.log(expectedBuild.revision)')
if [ ! -d "$src" ]; then
  git clone --depth=1 --revision="$rev" https://github.com/libretro/mgba.git "$src"
fi
if [ "$(git -C "$src" rev-parse HEAD)" != "$rev" ]; then
  echo "Expected mGBA $rev at $src. Leaving existing checkout alone." >&2
  exit 1
fi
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
