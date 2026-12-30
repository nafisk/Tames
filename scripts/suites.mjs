// Paths are relative to the source checkout. Discovery checks the list,
// never decides which tests to run or which processes can run together.
import {spawnSync} from 'node:child_process'
import {readdirSync} from 'node:fs'
import path, {join, relative} from 'node:path'

const root = join(import.meta.dirname, '..')
const smoke = 'tests/diagnostics/test.mjs'
const install = 'tests/build/install.test.mjs'
// Node sorts test paths even with concurrency one. Run the native build
// test separately so the legacy regression bridge exists before any app tests.
const build = 'tests/build/build.test.mjs'
// The old player detects running copies across homes. Run this group alone.
const serial = [
  // Measure directory startup and pane negotiation away from concurrent CPU and disk load.
  'tests/data/directory.test.mjs',
  'tests/terminal/display.test.mjs',
  'tests/ui/handhelds.test.mjs',
  'tests/app/profile-routing.test.mjs',
  'tests/app/doctor.test.mjs',
  'tests/data/import-replay.test.mjs',
  'tests/data/import.test.mjs',
  'tests/data/library.test.mjs',
  'tests/data/managed.test.mjs',
  'tests/data/preferences.test.mjs',
  'tests/data/upgrade/first-write.test.mjs',
  'tests/data/upgrade/compatibility.test.mjs',
  'tests/data/upgrade/rollback.test.mjs',
  'tests/data/upgrade/replay.test.mjs',
  'tests/data/upgrade/conversion.test.mjs',
  'tests/data/upgrade/snapshot.test.mjs',
  'tests/data/upgrade/guards.test.mjs',
  'tests/data/upgrade/inventory.test.mjs',
  'tests/data/lock.test.mjs',
  'tests/data/upgrade/legacy.test.mjs',
  'tests/data/upgrade/migration.test.mjs',
  // These create a fresh guarded home or run its archived writer. A v1
  // process in another test is visible even when the homes are separate.
  'tests/build/boundaries.test.mjs',
  'tests/systems/windows-role.test.mjs',
  'tests/systems/windows-gba.test.mjs',
  'tests/systems/windows-nes.test.mjs',
  'tests/runtime/sound.test.mjs',
  'tests/app/cli.test.mjs',
  'tests/data/catalog.test.mjs',
  'tests/data/storage/recovery.test.mjs',
  'tests/ui/ui.test.mjs',
  'tests/data/upgrade/v1.test.mjs',
  'tests/app/launch.test.mjs',
  'tests/data/storage/save-failure.test.mjs',
  'tests/app/switch.test.mjs',
  'tests/app/host.test.mjs',
  'tests/ui/console-menu.test.mjs'
]
const parallel = [
  'tests/runtime/handheld-audio.test.mjs',
  'tests/data/storage/profile-storage.test.mjs',
  'tests/build/gb-build.test.mjs',
  'tests/systems/gb-clock.test.mjs',
  'tests/systems/gb-memory.test.mjs',
  'tests/systems/gb-adapter.test.mjs',
  'tests/systems/gb-identity.test.mjs',
  'tests/systems/fixtures.test.mjs',
  'tests/build/content.test.mjs',
  'tests/data/zip-stream.test.mjs',
  'tests/data/zip-memory.test.mjs',
  'tests/data/zip-names.test.mjs',
  'tests/data/zip-directory.test.mjs',
  'tests/data/source.test.mjs',
  'tests/data/paths.test.mjs',
  'tests/ui/library.test.mjs',
  'tests/ui/large-menu.test.mjs',
  'tests/data/storage/reset.test.mjs',
  'tests/ui/pause.test.mjs',
  'tests/terminal/view.test.mjs',
  'tests/app/menu-audio.test.mjs',
  'tests/build/audio.test.mjs',
  'tests/systems/adapter.test.mjs',
  'tests/ui/bindings.test.mjs',
  'tests/systems/cartridge.test.mjs',
  'tests/systems/clock.test.mjs',
  'tests/ui/controls.test.mjs',
  'tests/diagnostics/demo.test.mjs',
  'tests/terminal/fallback.test.mjs',
  'tests/runtime/frame.test.mjs',
  'tests/runtime/frames.test.mjs',
  'tests/systems/identity.test.mjs',
  'tests/terminal/input.test.mjs',
  'tests/runtime/lifecycle.test.mjs',
  'tests/runtime/metrics.test.mjs',
  'tests/terminal/pane.test.mjs',
  'tests/ui/picker.test.mjs',
  'tests/data/storage/portable.test.mjs',
  'tests/app/process.test.mjs',
  'tests/data/storage/resume.test.mjs',
  'tests/data/storage/retention.test.mjs',
  'tests/runtime/runner.test.mjs',
  'tests/terminal/scale2x.test.mjs',
  'tests/data/storage/schema.test.mjs',
  'tests/data/settings.test.mjs',
  'tests/data/storage/slots.test.mjs',
  'tests/app/startup.test.mjs',
  'tests/data/storage/storage.test.mjs',
  'tests/data/storage/transition.test.mjs',
  'tests/data/upgrade/starters.test.mjs',
  'tests/terminal/video.test.mjs',
  'tests/data/storage/writer.test.mjs'
]

const ignored = new Set(['.git', '.native', 'node_modules', 'roms', 'saves', 'bios'])
export function suiteInventory(source = root, style = path) {
  const paths = [smoke, install, build, ...serial, ...parallel]
  const remaining = new Set(paths)
  if (remaining.size !== paths.length) throw Error('Duplicate test path in suite inventory')

  function scan(dir) {
    for (const item of readdirSync(join(source, dir), {withFileTypes:true})) {
      const file = style.join(dir, item.name).split(style.sep).join('/')
      if (item.isDirectory()) {
        if (!ignored.has(item.name)) scan(file)
      } else if (item.name === 'test.mjs' || item.name.endsWith('.test.mjs')) {
        if (!item.isFile() || !remaining.delete(file)) throw Error('Unexpected test in suite inventory')
      }
    }
  }
  scan('')
  if (remaining.size) throw Error('Missing test in suite inventory')
  return {smoke, install, build, serial, parallel}
}

const slashes = file => file.replaceAll('\\','/')

// Node reports a summary for each test process, then one for the run.
// Never infer suite coverage from a successful exit or a single pass count.
export default async function* report(events) {
  const failures = new Map()
  for await (const {type,data} of events) {
    if (type !== 'test:fail' && type !== 'test:summary') continue
    const file = data.file ? slashes(relative(root,slashes(data.file))) : null
    if (type === 'test:fail') {
      if (file && Number.isSafeInteger(data.line)) {
        if (!failures.has(file)) failures.set(file, new Set())
        failures.get(file).add(data.line)
      }
      continue
    }
    const lines = failures.get(file)
    yield JSON.stringify({file,success:data.success,...data.counts,lines:lines && [...lines]})+'\n'
  }
}

export function countResults(paths, output) {
  const missing = new Set(paths.map(slashes))
  const fail = () => { throw Error('Incomplete test run') }
  if (!paths.length || missing.size !== paths.length) fail()
  let total = 0, complete = false
  for (const line of output.trim().split('\n')) {
    const row = JSON.parse(line)
    if (complete || row.success !== true || !Number.isSafeInteger(row.tests) || row.tests <= 0 ||
        row.passed !== row.tests || row.skipped !== 0 || row.cancelled !== 0 ||
        row.failed !== 0 || row.todo !== 0) fail()
    if (row.file === null) {
      if (missing.size || row.tests !== total) fail()
      complete = true
    } else {
      if (typeof row.file !== 'string' || !missing.delete(slashes(row.file))) fail()
      total += row.tests
    }
  }
  if (!complete) fail()
  return total
}

function run(...args) {
  const result = spawnSync(process.execPath, ['--experimental-ffi', ...args], {cwd:root, stdio:'inherit'})
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

if (import.meta.main) {
  suiteInventory()
  if (process.argv[2] === 'install') {
    run('--test', ...(process.argv[3] === '--report' ? ['--test-reporter=./scripts/suites.mjs'] : []), install)
  } else {
    run(smoke)
    run('--test', build)
    run('--test', '--test-concurrency=1', ...serial)
    run('--test', ...parallel)
  }
}
