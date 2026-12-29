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
host=$(uname -s)
case "$host" in
  Darwin) export SDKROOT="${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}" ;;
  Linux) if [ "${1-}" = --legacy ]; then echo 'The legacy build requires macOS.' >&2; exit 1; fi ;;
  *) echo 'Use macOS or Linux.' >&2; exit 1 ;;
esac
stage=$(mktemp -d "$PWD/.native/build.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 1' INT TERM HUP
# Keep device inspection available even without the core or its dependencies.
if [ "${1-}" = --audio-probe ]; then
  if [ "$host" = Linux ]; then
    cc -std=c11 -O2 -Wall -Wextra -Werror native/linux/audio-probe.c -lSDL2 -o "$stage/audio-probe"
  else
    cc -std=c11 -O2 -Wall -Wextra -Werror native/audio/audio-probe.c -framework CoreAudio -o "$stage/audio-probe"
  fi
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
  if [ "$host" = Linux ]; then
    git init -q "$stage/mgba"
    git -C "$stage/mgba" fetch --depth=1 https://github.com/libretro/mgba.git "$rev"
    git -C "$stage/mgba" checkout -q --detach "$rev"
    mv -T -n "$stage/mgba" "$src"
  else
    git clone --depth=1 --revision="$rev" https://github.com/libretro/mgba.git "$src"
  fi
fi
if [ "$(git -C "$src" rev-parse HEAD)" != "$rev" ]; then
  echo "Expected mGBA $rev at $src. Leaving existing checkout alone." >&2
  exit 1
fi
if [ "${1-}" = --legacy ]; then
  test ! -L .native/legacy || exit 1
  mkdir -p .native/legacy
  node scripts/build.mjs --legacy "$src" "$stage" "$PWD/.native/legacy"
  node --experimental-ffi --input-type=module -e 'import {inspectLegacyStage} from "./tests/fixtures/mgba.mjs"; console.log(JSON.stringify(await inspectLegacyStage(process.argv[1])))' "${stage##*/}"
  node -e 'require("node:fs").renameSync(process.argv[1], ".native/legacy/bridge.dylib")' "$stage/bridge.dylib"
  exit 0
fi
cc -std=c11 -O2 -Wall -Wextra -Werror native/macos/tty-probe.c -o "$stage/tty-probe"
cc -std=c11 -O2 -Wall -Wextra -Werror native/macos/legacy-owner.c -o "$stage/legacy-owner"
cc -std=c11 -Wall -Wextra -Werror -x c - -o "$stage/publish" <<'C'
#ifdef __linux__
#define _GNU_SOURCE
#include <fcntl.h>
#else
#define _DARWIN_C_SOURCE
#endif
#include <stdio.h>
int main(int argc, char **argv) {
#ifdef __linux__
    if (argc == 2 && renameat2(AT_FDCWD, argv[1], AT_FDCWD, ".native", RENAME_EXCHANGE) == 0) return 0;
#else
    if (argc == 2 && renamex_np(argv[1], ".native", RENAME_SWAP) == 0) return 0;
#endif
    perror("Cannot publish native build");
    return 1;
}
C
if [ "$host" = Linux ]; then
  cc -std=c11 -O2 -Wall -Wextra -Werror -shared -fPIC native/linux/storage.c -o "$stage/storage.so"
fi
node scripts/build.mjs "$src" "$stage" "$PWD/.native"
node --experimental-ffi --input-type=module -e 'import {inspectStage} from "./src/app/probe.mjs"; console.log(JSON.stringify(await inspectStage(process.argv[1])))' "${stage##*/}"
# Keep both names local to this release. Refuse to replace unrelated launchers.
test -x terminal.mjs && test ! -L .native/bin || exit 1
if [ -e .native/bin ]; then
  for command in tames termgba; do
    test "$(readlink ".native/bin/$command")" = ../../terminal.mjs || exit 1
    test -x ".native/bin/$command" || exit 1
  done
fi
# Publish all verified libraries in one atomic directory exchange. A signal
# before or after the swap can never leave a partial update.
release=$(mktemp -d "$PWD/.native-next.XXXXXXXX")
trap 'rm -rf -- "$stage" "$release"' EXIT
mv "$stage" "$release/work"
# Clone existing caches and local tools without following links or copying
# the temporary compiler tree. Older players can keep their images mapped.
if [ "$host" = Linux ]; then
  cp -a --reflink=auto .native "$release/next"
  set -- storage.so
else
  cp -cRpP .native "$release/next"
  set -- gamepad
fi
# Retire only the old GB outputs in the staged copy. Never descend through
# a cache link or discard unexpected files alongside the old archive.
retired="$release/next/core-0c1234063968ea6acc36d00088602a2e52b086e83a7040b9fb4b43421a13df48"
rm -f "$release/next/gb-bridge.dylib"
test ! -L "$retired" || exit 1
if [ -e "$retired" ]; then
  rm -f "$retired/mgba_libretro.a" "$retired/receipt.json"
  rmdir "$retired"
fi
if [ ! -d "$release/next/bin" ]; then
  mkdir "$release/next/bin"
  ln -s ../../terminal.mjs "$release/next/bin/tames"
  ln -s ../../terminal.mjs "$release/next/bin/termgba"
fi
for name in audio-probe tty-probe legacy-owner audio.dylib bridge.dylib "$@"; do
  test ! -d "$release/next/$name" || exit 1
  mv -f "$release/work/$name" "$release/next/$name"
done
"$release/work/publish" "$release/next"
