# Tames source distribution

The source archive builds the terminal player. It contains the Tames changes to mGBA in `src/systems/mgba/compat.mjs`, the native bridges under `native/` and the exact npm lockfile. Build from its root with the Node version in `.node-version`, npm, Git, CMake and the Xcode command line tools on Apple silicon.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run core
.native/bin/tames doctor --json
```

The build uses the [pinned mGBA source](https://github.com/libretro/mgba/tree/0756cfb071bf1031b60777cfa02efa360a015c32) under the [Mozilla Public License 2.0](https://github.com/libretro/mgba/blob/0756cfb071bf1031b60777cfa02efa360a015c32/LICENSE). The installed copy includes `MGBA-LICENSE`. To reproduce the modified files, apply the patch functions using `scripts/build.mjs` through the build command above.

The Apple silicon runtime includes the [official Node distribution](https://nodejs.org/dist/v26.13.0/) and its `NODE-LICENSE`. The npm packages retain their notices. See `node_modules/@opentui/core-darwin-arm64/` for OpenTUI's native dependency licenses and `FFMPEG-SOURCE.md`. Before distributing a bottle, verify corresponding sources, notices and redistribution terms for all bundled components and Tames itself. No games or firmware are included.

## Release preparation

Use a clean, full checkout for these commands. Supply a new output folder outside the checkout. This example uses a disposable version.

```sh
scratch=$(mktemp -d)
npm run release:prepare -- --dry-run 0.0.0 "$scratch/preview"
(cd "$scratch/preview" && shasum -a 256 -c SHA256SUMS)
```

For a candidate, check out the reviewed local tag and replace `0.0.0` with its version. Run `npm run release:prepare -- --tag 0.0.0 "$scratch/candidate"`. The tag must be named `v0.0.0` in this example. Run `npm run release:prepare -- --check 0.0.0 "$scratch/candidate"` before uploading. This rebuilds from the tag and compares the archive, checksum file, revision and formula. None of these commands creates a tag, pushes to a tap or uploads files.

Keep the release private until both player release decisions, source and license reviews, the release suite and a clean Apple silicon install pass. Rehearse the candidate with a disposable local tap and a local file URL pointing to the checked archive. Run `brew audit nafisk/tap/tames` and `brew test nafisk/tap/tames`. Check play, detach, exact resume, upgrade, rollback and removal with disposable data. Check `type -a tames` each time.

For a prebuilt [bottle](https://docs.brew.sh/Bottles), use a clean build machine for each supported target. Install the candidate formula with `brew install --build-bottle nafisk/tap/tames`, then run `brew bottle --json --root-url="https://github.com/nafisk/Tames/releases/download/v$version" nafisk/tap/tames` with the actual version set. Verify the bottle, license notices, source availability and checksum on a clean host. Merge the generated bottle data into the staged formula using `brew bottle --merge --write --no-commit` with the JSON file. Review the bottle-only diff against the checked source formula. If this verification is unavailable, keep the source formula alone.

With explicit publication approval, attach the exact checked source archive, SHA256SUMS and any approved bottles to the matching GitHub release. Verify the public downloads against the staged checksums before merging the reviewed formula into `nafisk/homebrew-tap`. Record both revisions and preserve the previous artifacts. If an upgrade breaks the player, stop rollout, restore the previous verified recipe in the tap and reinstall it with `brew reinstall nafisk/tap/tames`. Keep newer saves intact and use a separate backup compatible with the older player.

## GitHub Actions

Pull requests and merge groups run CI. Require **Tames checks** on `main` after its first successful run. This final job requires every platform job to succeed. Keep full checkout history for the two historical save writers. The Mac job selects Xcode 27.3 (27C47) because the Swift helper has a reviewed binary digest. If that image changes, verify the toolchain before changing any pins. Linux uses SDL dummy audio. Windows runs seven portable checks with LF sources. Run [private Windows qualification](verification/windows.md) separately.

Nightly qualification runs at 07:23 UTC when the current main commit has no successful nightly run. A manual run forces a repeat. It repeats Linux and Windows checks and replaces the ordinary Mac tests with the offline release suite and temporary local install, upgrade, rollback and resume checks. These jobs use generated fixtures. Physical controller, live terminal, audible output and endurance checks remain manual.

### Configure once

- Allow the pinned GitHub checkout, Node setup and artifact upload actions. Protect version tags and restrict the `production` environment to the `main` branch. Configure a required reviewer where available.
- Set the environment secret `TAP_TOKEN` to a fine-grained token limited to `nafisk/homebrew-tap` with Contents and Pull requests read/write. Keep it out of repository files. Only the publication job uses this secret. The job uses the separate Tames workflow token to create the GitHub release.
- Keep the previous formula, archive and a compatible copy of player data for rollback.

### Publish a reviewed version

1. Push a new `vX.Y.Z` tag on a reviewed commit reachable from `main`. **Release candidate** runs extended checks, builds and checks the source, then audits and tests a temporary Homebrew installation on a separate Mac runner. The artifact contains the archive, checksums, formula and revision. It expires after 14 days. A tag alone never publishes.
2. Review the candidate summary and the exact archive. Confirm licenses, clean installation, hardware checks, save recovery, upgrade, rollback and removal. For an upgrade from v0.1.0, verify GBA resume and preservation and export of retired GB and GBC data. Verify the supported consoles against the release notes.
3. As repository owner, run **Publish approved release** from `main`. Enter the tag and successful candidate run ID and check the approval box. Review any production deployment request. The workflow rebuilds from the tag, compares all four files, then publishes only the archive and checksums. It checks both public downloads byte for byte before opening a Homebrew tap PR.
4. Review and merge the tap PR separately. If public verification fails, keep the tap unchanged. A repeat checks existing release assets without replacing them. If the tap branch already exists, inspect it and finish the existing PR or recover that branch manually. Never move a published tag to retry a release.
