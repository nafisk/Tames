#!/bin/sh
set -eu
cd -P "$(dirname "$0")"
umask 077
case "${1-}" in ''|--audio-probe) ;; *) echo 'Use npm run core or npm run core -- --audio-probe' >&2; exit 2 ;; esac
test ! -L .native || { echo 'Use a local .native directory.' >&2; exit 1; }
mkdir -p .native
stage=$(mktemp -d "$PWD/.native/build.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 1' INT TERM HUP
export SDKROOT="${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"
# Keep audio inspection available even if the emulator build fails.
cc -std=c11 -O2 -Wall -Wextra -Werror audio-probe.c -framework CoreAudio -o "$stage/audio-probe"
cc -std=c11 -O2 -Wall -Wextra -Werror terminal/tty-probe.c -o "$stage/tty-probe"
mv -f "$stage/audio-probe" .native/audio-probe
mv -f "$stage/tty-probe" .native/tty-probe
if [ "${1-}" = --audio-probe ]; then exit 0; fi
node --experimental-ffi native/inputs.mjs
src="$HOME/Developer/termgba-mgba"
rev=$(node --input-type=module -e 'import {expectedBuild} from "./native/compat.mjs"; console.log(expectedBuild.revision)')
if [ ! -d "$src" ]; then
  mkdir -p "$HOME/Developer"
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
  -framework AudioToolbox -framework AudioUnit -framework CoreAudio -o "$target"
node --experimental-ffi --input-type=module -e 'import {nativeBuild} from "./mgba.mjs"; console.log(JSON.stringify(nativeBuild(process.argv[1])))' "$target"
# Both launcher names stay local to this source release. A build in a
# second checkout never replaces a command on the current PATH.
if [ ! -e .native/bin ] && [ ! -L .native/bin ]; then
  mkdir "$stage/bin"
  ln -s ../../terminal.mjs "$stage/bin/tames"
  ln -s ../../terminal.mjs "$stage/bin/termgba"
  mv "$stage/bin" .native/bin
fi
test ! -L .native/bin && test -d .native/bin || exit 1
for command in tames termgba; do
  test "$(readlink ".native/bin/$command")" = ../../terminal.mjs || exit 1
  test -x ".native/bin/$command" || exit 1
done
# Older processes may still have their original library mapped.
mv -f "$probe" .native/legacy-owner
mv -f "$target" .native/bridge.dylib
