#!/bin/sh
set -eu
cd -P "$(dirname "$0")"
umask 077
case "$#:${1-}" in
  0:|1:--audio-probe|1:--legacy) ;;
  *) echo 'Use npm run core, sh build-core.sh --audio-probe or sh build-core.sh --legacy' >&2; exit 2 ;;
esac
test ! -L .native || { echo 'Use a local .native directory.' >&2; exit 1; }
mkdir -p .native
# A previous source install may have used the default 0755 umask result.
# Refuse links, other owners and writable shared directories before staging.
node --input-type=module -e '
  import {lstatSync,chmodSync} from "node:fs"
  const dir = lstatSync(".native")
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o022))
    throw Error("Use a private .native directory owned by this account.")
  if (dir.mode & 0o077) chmodSync(".native",0o700)
'
export SDKROOT="${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"
stage=$(mktemp -d "$PWD/.native/build.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 1' INT TERM HUP
# Keep device inspection available even without the core or its dependencies.
if [ "${1-}" = --audio-probe ]; then
  cc -std=c11 -O2 -Wall -Wextra -Werror native/audio/audio-probe.c -framework CoreAudio -o "$stage/audio-probe"
  cc -std=c11 -O2 -Wall -Wextra -Werror native/macos/tty-probe.c -o "$stage/tty-probe"
  mv -f "$stage/audio-probe" .native/audio-probe
  mv -f "$stage/tty-probe" .native/tty-probe
  exit 0
fi
node --experimental-ffi scripts/inputs.mjs "$@"
src="$HOME/Developer/termgba-mgba"
rev=$(node --input-type=module -e 'import {candidateBuild} from "./src/systems/mgba/compat.mjs"; console.log(candidateBuild.revision)')
if [ ! -d "$src" ] && [ "${1-}" != --legacy ]; then
  mkdir -p "$HOME/Developer"
  git clone --depth=1 --revision="$rev" https://github.com/libretro/mgba.git "$src"
fi
if [ "$(git -C "$src" rev-parse HEAD)" != "$rev" ]; then
  echo "Expected mGBA $rev at $src. Leaving existing checkout alone." >&2
  exit 1
fi
if [ "${1-}" = --legacy ]; then
  test ! -L .native/legacy || exit 1
  mkdir -p .native/legacy
  node scripts/build.mjs --legacy "$src" "$stage" "$PWD/.native/legacy"
  node --experimental-ffi --input-type=module -e 'import {inspectLegacyStage} from "./src/app/probe.mjs"; console.log(JSON.stringify(await inspectLegacyStage(process.argv[1])))' "${stage##*/}"
  node -e 'require("node:fs").renameSync(process.argv[1], ".native/legacy/bridge.dylib")' "$stage/bridge.dylib"
  exit 0
fi
cc -std=c11 -O2 -Wall -Wextra -Werror native/macos/tty-probe.c -o "$stage/tty-probe"
cc -std=c11 -O2 -Wall -Wextra -Werror native/macos/legacy-owner.c -o "$stage/legacy-owner"
cc -std=c11 -Wall -Wextra -Werror -x c - -o "$stage/publish" <<'C'
#define _DARWIN_C_SOURCE
#include <stdio.h>
int main(int argc, char **argv) {
    if (argc == 2 && renamex_np(argv[1], ".native", RENAME_SWAP) == 0) return 0;
    perror("Cannot publish native build");
    return 1;
}
C
node scripts/build.mjs "$src" "$stage" "$PWD/.native"
node --experimental-ffi --input-type=module -e 'import {inspectGbStage} from "./src/app/probe.mjs"; console.log(JSON.stringify(await inspectGbStage(process.argv[1])))' "${stage##*/}"
node --experimental-ffi --input-type=module -e 'import {inspectStage} from "./src/app/probe.mjs"; console.log(JSON.stringify(await inspectStage(process.argv[1])))' "${stage##*/}"
# Keep both names local to this release. Refuse to replace unrelated launchers.
test -x terminal.mjs && test ! -L .native/bin || exit 1
if [ -e .native/bin ]; then
  for command in tames termgba; do
    test "$(readlink ".native/bin/$command")" = ../../terminal.mjs || exit 1
    test -x ".native/bin/$command" || exit 1
  done
fi
# Publish all verified libraries in one Darwin directory exchange. A signal
# before or after the swap can never leave a partial update.
release=$(mktemp -d "$PWD/.native-next.XXXXXXXX")
trap 'rm -rf -- "$stage" "$release"' EXIT
mv "$stage" "$release/work"
# Clone existing caches and local tools without following links or copying
# the temporary compiler tree. Older players can keep their images mapped.
cp -cRpP .native "$release/next"
if [ ! -d "$release/next/bin" ]; then
  mkdir "$release/next/bin"
  ln -s ../../terminal.mjs "$release/next/bin/tames"
  ln -s ../../terminal.mjs "$release/next/bin/termgba"
fi
for name in audio-probe tty-probe legacy-owner audio.dylib bridge.dylib gb-bridge.dylib; do
  test ! -d "$release/next/$name" || exit 1
  mv -f "$release/work/$name" "$release/next/$name"
done
"$release/work/publish" "$release/next"
