#!/bin/sh
set -eu
cd -P "$(dirname "$0")"
src="$HOME/Developer/termgba-mgba"
rev=0756cfb071bf1031b60777cfa02efa360a015c32
if [ ! -d "$src" ]; then
  git clone --depth=1 --revision="$rev" https://github.com/libretro/mgba.git "$src"
fi
if [ "$(git -C "$src" rev-parse HEAD)" != "$rev" ]; then
  echo "Expected mGBA $rev at $src. Leaving existing checkout alone." >&2
  exit 1
fi
# The stock libretro restore masks the cartridge RAM until a later sync.
# This player always restores the matching RAM with its snapshot. Request
# immediate writeback on a private copy so the live .srm keeps updating.
mkdir -p .native
srcdir="$PWD/.native/mgba-$rev"
if [ ! -f "$srcdir/.ready" ]; then
  mkdir -p "$srcdir"
  git -C "$src" archive --output="$PWD/.native/source.tar" "$rev"
  tar xf .native/source.tar -C "$srcdir"
  rm .native/source.tar
  touch "$srcdir/.ready"
fi
libretro="$srcdir/src/platform/libretro/libretro.c"
sed -i '' 's/mCoreLoadStateNamed(core, vfm, SAVESTATE_RTC)/mCoreLoadStateNamed(core, vfm, SAVESTATE_SAVEDATA | SAVESTATE_RTC)/' "$libretro"
grep -Fq 'mCoreLoadStateNamed(core, vfm, SAVESTATE_SAVEDATA | SAVESTATE_RTC)' "$libretro"
cmake -S "$srcdir" -B .native/core -DCMAKE_BUILD_TYPE=Release \
  -DSKIP_LIBRARY=ON -DDISABLE_DEPS=ON -DENABLE_DEBUGGERS=OFF \
  -DBUILD_QT=OFF -DBUILD_SDL=OFF -DENABLE_SCRIPTING=OFF \
  -DENABLE_GDB_STUB=OFF -DBUILD_LIBRETRO=ON -DLIBRETRO_STATIC=ON
cmake --build .native/core --target mgba_libretro --parallel 6
# An older player may still have its dylib mapped while an update builds.
target=".native/bridge.$$.dylib"
probe=".native/legacy-owner.$$"
trap 'rm -f "$target" "$probe"' EXIT
cc -std=c11 -O2 -Wall -Wextra -Werror storage/legacy-owner.c -o "$probe"
cc -std=c11 -dynamiclib -O3 -Wall -Wextra -Werror -I"$srcdir/src/platform/libretro" \
  bridge.c sound.c .native/core/mgba_libretro.a -framework CoreFoundation \
  -framework AudioToolbox -framework AudioUnit -o "$target"
mv -f "$probe" .native/legacy-owner
mv -f "$target" .native/bridge.dylib
