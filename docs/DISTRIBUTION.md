# Tames source distribution

The source archive builds the terminal player. It contains the Tames changes to mGBA in `src/systems/mgba/compat.mjs`, the native bridges under `native/` and the exact npm lockfile. Build from its root with the Node version in `.node-version`, npm, Git, CMake and the Xcode command line tools on Apple silicon.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run core
.native/bin/tames doctor --json
```

The build uses the [pinned mGBA source](https://github.com/libretro/mgba/tree/0756cfb071bf1031b60777cfa02efa360a015c32) under the [Mozilla Public License 2.0](https://github.com/libretro/mgba/blob/0756cfb071bf1031b60777cfa02efa360a015c32/LICENSE). The installed copy includes `MGBA-LICENSE`. To reproduce the modified files, apply the patch functions using `scripts/build.mjs` through the build command above.

The Apple silicon runtime includes the [official Node distribution](https://nodejs.org/dist/v26.13.0/) and its `NODE-LICENSE`. The npm packages retain their notices. See `node_modules/@opentui/core-darwin-arm64/` for OpenTUI's native dependency licenses and `FFMPEG-SOURCE.md`. Before distributing a bottle, verify corresponding sources, notices and redistribution terms for all bundled components and Tames itself. No games or firmware are included.
