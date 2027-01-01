// Advance only in the PR that completes the corresponding move. Release
// checks always use this revision's step, never a flag from the environment.
import {execFileSync} from 'node:child_process'
import {lstatSync} from 'node:fs'
import {basename, join} from 'node:path'
import {writerHistory} from './history.mjs'

export const recordedStep = 265
const steps = [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 28, 32, 37, 38, 39, 40, 41, 42, 43, 46, 47, 49, 50, 51, 55, 56, 57, 59, 61, 63, 65, 71, 75, 76, 80, 83, 86, 87, 89, 90, 91, 92, 93, 94, 97, 100, 101, 102, 103, 104, 105, 106, 116, 117, 118, 119, 120, 121, 122, 123, 125, 126, 140, 141, 142, 143, 144, 145, 229, 230, 232, 237, 238, 240, 250, 251, 252, 253, 254, 255, 256, 257, 258, 259, 260, 261, 262, 263, 264, 265]

// Step, destination directory, original paths. Zero keeps the entire path.
const originals = [
  [0, '', `
    .gitignore .node-version BACKLOG.md build-core.sh docs/RESEARCH.md docs/TERMINAL.md
    docs/verification/audio.md docs/verification/baseline.md docs/verification/candidate.md
    docs/verification/display.md docs/verification/gba.md docs/verification/host.md
    docs/verification/library.md docs/verification/release.md docs/verification/storage.md
    docs/verification/terminals.md docs/verification/timing.md docs/verification/upgrade.md
    package-lock.json package.json README.md ROADMAP.md scripts/verify-release.mjs terminal.mjs`],
  [7, 'tests/systems/', 'adapter.test.mjs cartridge.test.mjs clock.test.mjs identity.test.mjs'],
  [7, 'tests/ui/', `
    bindings.test.mjs console-menu.test.mjs controls.test.mjs picker.test.mjs ui.test.mjs`],
  [7, 'tests/build/', 'build.test.mjs scripts/install.test.mjs'],
  [7, 'tests/data/', 'catalog.test.mjs library.test.mjs lock.test.mjs settings.test.mjs'],
  [7, 'tests/app/', `
    cli.test.mjs doctor.test.mjs host.test.mjs launch.test.mjs process.test.mjs startup.test.mjs
    switch.test.mjs`],
  [7, 'tests/diagnostics/', 'demo.test.mjs test.mjs'],
  [7, 'tests/terminal/', `
    display.test.mjs fallback.test.mjs input.test.mjs pane.test.mjs scale2x.test.mjs video.test.mjs`],
  [7, 'tests/runtime/', `
    frame.test.mjs frames.test.mjs lifecycle.test.mjs metrics.test.mjs runner.test.mjs
    sound.test.mjs`],
  [7, 'tests/data/upgrade/', 'legacy.test.mjs migration.test.mjs v1.test.mjs'],
  [7, 'tests/data/storage/', `
    portable.test.mjs recovery.test.mjs resume.test.mjs retention.test.mjs save-failure.test.mjs
    schema.test.mjs slots.test.mjs storage.test.mjs transition.test.mjs writer.test.mjs`],
  [8, 'tools/checks/', `
    audio-check.mjs audio-fixture.mjs docs/measure.mjs docs/timing.mjs kitty-pty.py`],
  [8, 'tools/preview/', 'build.mjs viewer.html'],
  [8, 'tests/fixtures/', `
    fixtures/arm.mjs fixtures/audio-endurance.mjs fixtures/candidate-pty.py fixtures/candidate.py
    fixtures/cartridges.mjs fixtures/console.mjs fixtures/crash-checkpoint.mjs
    fixtures/cut-detach.mjs fixtures/full-volume.mjs fixtures/home.mjs fixtures/host-pty.py
    fixtures/inspection-pty.py fixtures/keypad.mjs fixtures/legacy-player.mjs
    fixtures/library-pty.py fixtures/lock-holder.mjs fixtures/matrix-pty.py fixtures/pane-pty.py
    fixtures/pane.mjs fixtures/presentation.mjs fixtures/raster.mjs fixtures/raster.py
    fixtures/records.mjs fixtures/save-fault.mjs fixtures/shutdown-pty.py
    fixtures/slow-checkpoint.mjs fixtures/stall-pty.py fixtures/stall.mjs
    fixtures/storage-writer.mjs fixtures/storage.mjs fixtures/supervised.mjs fixtures/upgrade-pty.py
    fixtures/v1.mjs`],
  [9, 'native/audio/', 'audio-probe.c sound.c sound.h'],
  [9, 'native/mgba/', 'bridge.c native/frame.h'],
  [9, 'scripts/', 'native/build.mjs native/inputs.mjs'],
  [9, 'tests/native/', 'native/frame-test.c sound-test.c'],
  [9, 'native/macos/', 'storage/legacy-owner.c terminal/tty-probe.c'],
  [10, 'src/diagnostics/', 'battle.js field.mjs player.mjs test-rom.mjs'],
  [10, 'src/systems/', 'host/adapter.mjs host/profile.mjs identity.mjs'],
  [10, 'src/systems/mgba/', 'host/mgba-input.mjs mgba.mjs native/compat.mjs native/state.mjs'],
  [11, 'src/data/library/', `
    library/activity.mjs library/catalog.mjs library/import.mjs library/managed.mjs
    library/preview.mjs library/query.mjs library/repair.mjs`],
  [11, 'src/data/', `
    session.mjs settings.mjs storage/files.mjs storage/launch.mjs storage/lock.mjs
    storage/preferences.mjs`],
  [11, 'src/data/storage/', `
    storage/generation.mjs storage/index.mjs storage/offline.mjs storage/portable.mjs
    storage/read.mjs storage/recovery.mjs storage/retention.mjs storage/schema.mjs
    storage/slot-service.mjs storage/slots.mjs storage/transition.mjs storage/worker.mjs
    storage/writer.mjs`],
  [11, 'src/data/upgrade/', 'storage/legacy.mjs storage/migrate.mjs'],
  [12, 'src/app/', `
    app.mjs cli.mjs doctor.mjs host/application.mjs host/controller.mjs host/launch.mjs
    host/probe.mjs host/reconcile.mjs host/recovery.mjs host/startup.mjs host/supervisor.mjs
    host/switch.mjs host/view-channel.mjs inspection.mjs`],
  [12, 'src/runtime/', `
    host/audio.mjs host/checkpoints.mjs host/child.mjs host/frame.mjs host/frames.mjs
    host/lifecycle.mjs host/metrics.mjs host/runner.mjs host/snapshot.mjs playback.mjs`],
  [13, 'src/terminal/', `
    cells.mjs display.mjs fallback.mjs host/geometry.mjs raster.mjs renderer.mjs scale2x.mjs
    terminal/input.mjs terminal/inspection.mjs terminal/pane.mjs terminal/probes.mjs
    terminal/video.mjs`],
  [13, 'src/ui/screens/', `
    ui/add.mjs ui/console.mjs ui/home.mjs ui/import.mjs ui/library.mjs ui/pause.mjs ui/picker.mjs
    ui/play.mjs ui/portable.mjs ui/preview.mjs ui/recovery.mjs ui/settings.mjs ui/setup.mjs
    ui/slots.mjs`],
  [13, 'src/ui/controls/', 'ui/bindings.mjs ui/controls.mjs ui/focus.mjs'],
  [13, 'src/ui/', `
    ui/decision.mjs ui/feedback.mjs ui/field.mjs ui/home-art.mjs ui/menu.mjs ui/navigation.mjs
    ui/screen.mjs`],
  [13, 'src/terminal/view/', 'ui/illustrations.mjs ui/picture.mjs ui/view.mjs'],
  [13, 'src/ui/layouts/', 'ui/layout.mjs'],
  [101, 'retire', `
    starters/build.mjs starters/bundle.mjs starters/link-gba.mjs starters/night-circuit.c
    starters/registry.mjs starters/riverbend.c`]
]

const screenshots = ['docs/screens/consoles.svg', 'docs/screens/pause.svg']

const workflows = ['ci','nightly','release','publish'].map(name => '.github/workflows/' + name + '.yml')

// Later files do not satisfy missing paths in the original tree.
const additions = [
  [0, '', `
    docs/verification/phase-0-baseline.md scripts/history.mjs scripts/suites.mjs
    scripts/verify-layout.mjs`],
  [8, 'tests/fixtures/', 'fixtures/archived-v1.mjs fixtures/v1-homes.mjs'],
  [106, 'retire', 'src/app/v1-entry.mjs', 12],
  [0, '', 'src/contracts/records.mjs src/contracts/snapshot.mjs', 14],
  [0, '', 'src/data/root.mjs src/diagnostics/session.mjs', 15],
  [0, '', `
    src/data/preview.mjs
    src/data/storage/activity.mjs
    src/data/upgrade/convert.mjs
    src/data/worker-entry.mjs`, 16],
  [0, '', `
    src/terminal/session.mjs
    src/diagnostics/preview.mjs
    src/diagnostics/scenes.mjs
    tests/fixtures/preview.mjs`, 17],
  [0, '', 'src/contracts/metrics.mjs src/terminal/view/writer.mjs', 18],
  [0, '', 'src/app/library.mjs src/app/routes.mjs', 19],
  [0, '', 'src/contracts/bindings.mjs src/app/preferences.mjs', 20],
  [0, '', `
    src/ui/layouts/width.mjs
    src/ui/layouts/footer.mjs
    src/ui/layouts/home.mjs
    src/ui/layouts/consoles.mjs
    src/ui/layouts/library.mjs
    src/ui/layouts/menu.mjs`, 21],
  [0, '', 'src/contracts/receipt.mjs', 22],
  [0, '', `
    src/systems/registry.mjs
    src/systems/mgba/load.mjs
    tests/fixtures/retention-worker.mjs`, 23],
  [0, '', `
    src/runtime/runner-entry.mjs
    tests/fixtures/runner.mjs
    tests/fixtures/runner-entry.mjs
    tests/fixtures/v1-attach.mjs`, 24],
  [0, '', 'src/systems/cartridge.mjs src/runtime/trial.mjs src/data/storage/trial.mjs', 25],
  [0, '', `
    scripts/verify-boundaries.mjs
    tests/build/boundaries.test.mjs
    tests/fixtures/mgba.mjs`, 26],
  [0, '', 'src/data/library/catalog-records.mjs', 28],
  [0, '', 'tests/fixtures/v2-crashes.mjs', 32],
  [0, '', 'src/data/upgrade/lease.mjs', 37],
  [0, '', 'src/data/upgrade/inventory.mjs tests/data/upgrade/inventory.test.mjs', 38],
  [0, '', 'src/data/upgrade/guards.mjs tests/data/upgrade/guards.test.mjs', 39],
  [0, '', 'src/data/upgrade/snapshot.mjs tests/data/upgrade/snapshot.test.mjs', 40],
  [0, '', 'src/data/upgrade/starters.mjs tests/data/upgrade/starters.test.mjs', 41],
  [0, '', 'src/data/upgrade/journal.mjs tests/data/upgrade/conversion.test.mjs', 42],
  [0, '', 'src/data/upgrade/replay.mjs tests/data/upgrade/replay.test.mjs', 43],
  [0, '', 'tests/data/upgrade/rollback.test.mjs', 46],
  [0, '', 'native/mgba/bridge-v4.c src/systems/mgba/candidate.mjs tests/native/bridge-v4-test.c', 47],
  [0, '', `
    native/audio/v2/audio-build.c native/audio/v2/sound.c native/audio/v2/sound.h
    src/systems/audio-compat.mjs src/systems/audio.mjs tests/build/audio.test.mjs`, 49],
  [0, '', 'tests/native/sound-v2-test.c', 50],
  [0, '', 'src/app/menu-audio.mjs tests/app/menu-audio.test.mjs', 51],
  [0, '', 'tests/data/upgrade/compatibility.test.mjs tests/fixtures/compatibility-trial.mjs', 55],
  [0, '', 'tests/fixtures/settings-pty.py', 56],
  [0, '', 'tests/terminal/view.test.mjs', 57],
  [0, '', 'tests/fixtures/focus.mjs', 59],
  [0, '', 'src/data/settings-writer.mjs src/data/settings-worker.mjs src/app/settings-owner.mjs tests/data/preferences.test.mjs', 61],
  [0, '', 'src/app/graphics-settings.mjs', 63],
  [0, '', 'tests/fixtures/menus.mjs', 65],
  [0, '', 'tests/ui/pause.test.mjs', 71],
  [0, '', 'tests/fixtures/slot-launch.mjs', 75],
  [0, '', 'tests/data/storage/reset.test.mjs tests/fixtures/candidate-trial.mjs', 76],
  [0, '', 'src/ui/console-art.mjs', 80],
  [0, '', 'tests/ui/library.test.mjs', 83],
  [0, '', 'src/data/library/paths.mjs tests/data/paths.test.mjs', 86],
  [0, '', 'src/data/library/directory.mjs src/data/library/list-worker.mjs tests/data/directory.test.mjs', 87],
  [0, '', 'src/data/library/source.mjs tests/data/source.test.mjs', 89],
  [0, '', 'src/data/library/zip-directory.mjs tests/data/zip-directory.test.mjs tests/fixtures/archive.mjs', 90],
  [0, '', 'src/data/library/zip-names.mjs tests/data/zip-names.test.mjs', 91],
  [0, '', 'src/data/library/zip-stream.mjs tests/data/zip-stream.test.mjs tests/data/zip-memory.test.mjs', 92],
  [0, '', 'src/app/selection.mjs src/data/library/selection.mjs tests/data/import.test.mjs', 93],
  [0, '', 'src/data/library/import-intent.mjs tests/data/managed.test.mjs', 94],
  [0, '', 'src/data/library/import-replay.mjs tests/data/import-replay.test.mjs', 97],
  [0, '', 'scripts/inspect-content.mjs tests/build/content.test.mjs', 100],
  [0, '', 'tests/data/upgrade/first-write.test.mjs tests/fixtures/candidate-launch.mjs', 102],
  [0, '', 'tests/fixtures/candidate-runner.mjs', 103],
  [0, '', 'tests/fixtures/import-pty.py', 104],
  [0, '', 'scripts/acceptance.mjs tests/fixtures/phase-0.mjs', 105],
  [0, '', 'src/data/player-worker.mjs tests/fixtures/legacy-runner.mjs', 106],
  [0, '', `
    docs/verification/phase-0/source.md docs/verification/phase-0/storage.md
    docs/verification/phase-0/library.md docs/verification/phase-0/menus.md
    docs/verification/phase-0/import.md docs/verification/phase-0/play.md
    docs/verification/phase-0/sound.md docs/verification/phase-0/install.md
    docs/verification/phase-0/decision.md
  `, 116],
  [0, '', 'tests/fixtures/handhelds.mjs tests/fixtures/gb-clock.mjs tests/systems/fixtures.test.mjs', 116],
  [0, '', 'src/systems/gb-profile.mjs tests/systems/gb-identity.test.mjs', 117],
  [232, 'retire', 'native/mgba/gb-bridge.c', 118],
  [0, '', 'tests/build/gb-build.test.mjs', 118],
  [232, 'retire', 'src/systems/mgba/gb.mjs', 119],
  [0, '', 'tests/systems/gb-adapter.test.mjs', 119],
  [232, 'retire', 'src/systems/mgba/gb-memory.mjs', 120],
  [0, '', 'tests/systems/gb-memory.test.mjs', 120],
  [0, '', 'src/systems/mgba/gb-clock.mjs tests/systems/gb-clock.test.mjs', 121],
  [0, '', 'tests/app/profile-routing.test.mjs', 122],
  [0, '', 'tests/ui/handhelds.test.mjs tests/fixtures/switch-pty.py', 123],
  [0, '', 'src/ui/layouts/confirm-game.mjs src/ui/layouts/pause.mjs tests/ui/large-menu.test.mjs', 125],
  [0, '', 'scripts/release-plan.mjs tests/data/storage/profile-storage.test.mjs tests/runtime/handheld-audio.test.mjs', 126],
  [0, '', 'docs/BUILD.md docs/PROGRESS.md', 126],
  [0, '', screenshots.join(' '), 126],
  [0, '', 'src/contracts/themes.mjs', 140],
  [0, '', 'native/linux/audio-probe.c native/linux/storage.c tests/fixtures/linux-pty.py', 141],
  [0, '', 'scripts/distribution/bundle.mjs scripts/distribution/local.mjs tests/fixtures/local-install.py', 142],
  [0, '', 'scripts/distribution/source.mjs docs/DISTRIBUTION.md', 143],
  [0, '', 'scripts/distribution/formula.mjs', 144],
  [0, '', 'scripts/distribution/prepare.mjs', 145],
  [0, '', 'native/gamepad/main.swift', 229],
  [0, '', 'src/data/upgrade/copy-home.mjs', 230],
  [0, '', 'native/libretro/host.c src/systems/libretro.mjs', 237],
  [0, '', 'tests/native/libretro-test.c', 238],
  [0, '', 'src/systems/nes.mjs', 240],
  [0, '', 'scripts/windows/preflight.ps1', 250],
  [0, '', 'scripts/windows/build.ps1', 251],
  [0, '', 'native/windows/images.c src/systems/windows.mjs', 252],
  [0, '', 'native/windows/launcher.c', 253],
  [0, '', 'native/windows/files.c src/systems/windows-files.mjs tests/native/windows-files.c', 254],
  [0, '', 'native/windows/audio.c native/windows/audio-probe.c scripts/windows/audio.mjs tests/native/windows-audio-test.c', 255],
  [0, '', `native/windows/restrict.c src/systems/windows-role.mjs tests/fixtures/windows-adapter.mjs
    tests/native/windows-restrict.c tests/systems/windows-role.test.mjs`, 256],
  [0, '', 'native/windows/locks.c tests/native/windows-locks.c', 257],
  [0, '', 'native/windows/gamepad.c', 258],
  [0, '', 'scripts/windows/gba.ps1 scripts/windows/gba.mjs tests/systems/windows-gba.test.mjs', 259],
  [0, '', 'tests/fixtures/windows-stall.mjs', 260],
  [0, '', 'scripts/windows/nes.ps1 scripts/windows/nes.mjs tests/systems/windows-nes.test.mjs', 261],
  [0, '', 'docs/verification/windows-recovery.md tests/fixtures/windows-save.mjs', 262],
  [0, '', 'docs/verification/windows.md tests/fixtures/windows-player.mjs tests/fixtures/windows-combined.mjs', 263],
  [0, '', 'tests/fixtures/windows-output.mjs tests/fixtures/windows-timing.mjs', 264],
  [0, '', workflows.join(' ') + ' scripts/windows/portable.mjs', 265]
]

export function sourcePath(file) {
  if (workflows.includes(file)) return true
  if (file === 'scripts/windows/preflight.ps1' || file === 'scripts/windows/build.ps1' ||
      file === 'scripts/windows/gba.ps1' || file === 'scripts/windows/nes.ps1' ||
      file === 'native/gamepad/main.swift' || screenshots.includes(file)) return true
  if (!/^(?:\.node-version|\.gitignore|package(?:-lock)?\.json|.+\.(?:[ch]|m?js|md|html|py|sh))$/.test(file)
      || /(^|\/)(?:\.env|\.native|node_modules|roms|bios|saves)(?:[./]|$)/i.test(file))
    return false
  return !/[\\\x00-\x1f\x7f]/.test(file) &&
    file.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git')
}

function checkPaths(paths) {
  const names = new Map()
  const files = new Set()
  for (const file of paths) {
    if (!sourcePath(file)) throw Error('Forbidden source path')
    if (files.has(file)) throw Error('Duplicate source path')
    files.add(file)
    // Compare directory spelling as well, even on case-sensitive volumes.
    let path = ''
    for (const part of file.split('/')) {
      path = path ? path + '/' + part : part
      const key = path.normalize('NFC').toLowerCase()
      if (names.has(key) && names.get(key) !== path) throw Error('Case collision in source paths')
      names.set(key, path)
    }
  }
  return files
}

function project(rows, step) {
  const paths = []
  for (const [move, dir, sources, addedAt = 0] of rows) {
    if (step < addedAt) continue
    for (const source of sources.trim().split(/\s+/)) {
      if (!move || move > step) paths.push(source)
      else if (dir !== 'retire') paths.push(dir + basename(source))
    }
  }
  return paths
}

export function layoutAt(step) {
  if (!steps.includes(step)) throw Error('Unknown layout step')
  const retained = project(originals, step)
  const added = project(additions, step)
  if (retained.length !== (step < 101 ? 233 : 227)) throw Error('Wrong original file count')
  checkPaths([...retained, ...added])
  return {retained, added}
}

function exact(paths, expected) {
  const files = checkPaths(paths)
  if (files.size !== expected.length || expected.some(path => !files.has(path)))
    throw Error('Missing or misplaced source file')
}

export function verifyLayout(files, step = recordedStep) {
  const {retained, added} = layoutAt(step)
  // The frozen release recipe must keep working as evidence lands in order.
  if (step === 106 || step >= 126) {
    const phase = step === 106 ? 0 : 1
    const reports = phase === 0 ? ['source','storage','library','menus','import','play','sound','install','decision']
      : ['source','menus','import','storage','library','play','sound','switch','install','decision']
    for (const name of reports) {
      const report = 'docs/verification/phase-' + phase + '/' + name + '.md'
      if (!files.includes(report)) break
      added.push(report)
    }
  }
  exact(files, [...retained, ...added])
  return {originals:retained.length, additions:added.length}
}

if (import.meta.main) {
  const cwd = join(import.meta.dirname, '..')
  function git(...args) {
    return execFileSync('git', args, {cwd, encoding:'utf8', stdio:['ignore', 'pipe', 'ignore'],
      env:{...process.env, GIT_NO_REPLACE_OBJECTS:'1', GIT_NO_LAZY_FETCH:'1', GIT_ALLOW_PROTOCOL:'file'}})
      .split('\0').filter(Boolean)
  }
  try {
    const {threeSlot} = writerHistory(cwd)
    exact(git('ls-tree', '-rz', '--name-only', threeSlot.tree), layoutAt(6).retained)
    for (const step of steps) layoutAt(step)
    const files = git('ls-files', '-z', '--cached', '--others', '--exclude-standard')
    // Include misplaced ignored saves in the audit without reading any of their contents.
    const privatePatterns = ['**/saves/**', '**/*.sav', '**/*.srm', '**/*.rtc', '**/*.state*']
    if (git('ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--',
      ...privatePatterns.map(name => ':(glob,icase)' + name), ':!node_modules', ':!.native').length)
      throw Error('Private data in the source tree')
    const count = verifyLayout(files)
    if (files.some(file => !lstatSync(join(cwd, file)).isFile())) throw Error('Expected regular files')
    console.log('Layout step '+recordedStep+', '+count.originals+' original files, '+count.additions+' later files')
  } catch {
    console.error('Source layout mismatch. Check the full Git history and recorded moves.')
    process.exitCode = 1
  }
}
