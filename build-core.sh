#!/bin/sh
set -eu
cd -P "$(dirname "$0")"
umask 077
case "${1-}" in ''|--audio-probe|--candidate) ;; *) echo 'Use npm run core, npm run core -- --audio-probe, or npm run core -- --candidate' >&2; exit 2 ;; esac
test ! -L .native || { echo 'Use a local .native directory.' >&2; exit 1; }
mkdir -p .native
export SDKROOT="${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"
if [ "${1-}" = --candidate ]; then
  test ! -L .native/candidate || { echo 'Use a local .native/candidate directory.' >&2; exit 1; }
  node scripts/build.mjs --audio
  stage=$(mktemp -d "$PWD/.native/candidate/build.XXXXXXXX")
  trap 'rm -rf -- "$stage"' EXIT
  trap 'exit 1' INT TERM HUP
  node --experimental-ffi scripts/inputs.mjs --candidate
  # Reuse the local source already prepared by the installed build.
  src="$HOME/Developer/termgba-mgba"
  rev=$(node --input-type=module -e 'import {candidateBuild} from "./src/systems/mgba/compat.mjs"; console.log(candidateBuild.revision)')
  test "$(git -C "$src" rev-parse HEAD)" = "$rev" || { echo 'Run npm run core first.' >&2; exit 1; }
  node scripts/build.mjs --candidate "$src" "$stage" "$PWD/.native/candidate"
  node --experimental-ffi --input-type=module -e 'import {inspectCandidateStage} from "./src/app/probe.mjs"; console.log(JSON.stringify(await inspectCandidateStage(process.argv[1])))' "${stage##*/}"
  # Rename to the exact path. A directory at the destination must fail.
  node -e 'require("node:fs").renameSync(process.argv[1], ".native/candidate/bridge.dylib")' "$stage/bridge.dylib"
  exit 0
fi
stage=$(mktemp -d "$PWD/.native/build.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 1' INT TERM HUP
# Keep audio inspection available even if the emulator build fails.
if [ "${1-}" != --audio-probe ]; then node --experimental-ffi scripts/inputs.mjs; fi
cc -std=c11 -O2 -Wall -Wextra -Werror native/audio/audio-probe.c -framework CoreAudio -o "$stage/audio-probe"
cc -std=c11 -O2 -Wall -Wextra -Werror native/macos/tty-probe.c -o "$stage/tty-probe"
mv -f "$stage/audio-probe" .native/audio-probe
mv -f "$stage/tty-probe" .native/tty-probe
if [ "${1-}" = --audio-probe ]; then exit 0; fi
src="$HOME/Developer/termgba-mgba"
rev=$(node --input-type=module -e 'import {expectedBuild} from "./src/systems/mgba/compat.mjs"; console.log(expectedBuild.revision)')
if [ ! -d "$src" ]; then
  mkdir -p "$HOME/Developer"
  git clone --depth=1 --revision="$rev" https://github.com/libretro/mgba.git "$src"
fi
if [ "$(git -C "$src" rev-parse HEAD)" != "$rev" ]; then
  echo "Expected mGBA $rev at $src. Leaving existing checkout alone." >&2
  exit 1
fi
node scripts/build.mjs "$src" "$stage" "$PWD/.native"
target="$stage/bridge.dylib"
probe="$stage/legacy-owner"
cc -std=c11 -O2 -Wall -Wextra -Werror native/macos/legacy-owner.c -o "$probe"
node --experimental-ffi --input-type=module -e 'import {inspectStage} from "./src/app/probe.mjs"; console.log(JSON.stringify(await inspectStage(process.argv[1])))' "${stage##*/}"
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
