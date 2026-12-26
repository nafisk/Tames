// Paths are relative to the source checkout. Discovery checks the list,
// never decides which tests to run or which processes can run together.
import {spawnSync} from 'node:child_process'
import {readdirSync} from 'node:fs'
import {join} from 'node:path'

const root = join(import.meta.dirname, '..')
const smoke = 'test.mjs'
const install = 'scripts/install.test.mjs'
// The old player detects running copies across homes. Run this group alone.
const serial = [
  'legacy.test.mjs',
  'migration.test.mjs',
  'launch.test.mjs',
  'save-failure.test.mjs',
  'switch.test.mjs',
  'host.test.mjs',
  'console-menu.test.mjs'
]
const parallel = [
  'adapter.test.mjs',
  'bindings.test.mjs',
  'build.test.mjs',
  'cartridge.test.mjs',
  'catalog.test.mjs',
  'cli.test.mjs',
  'clock.test.mjs',
  'controls.test.mjs',
  'demo.test.mjs',
  'display.test.mjs',
  'doctor.test.mjs',
  'fallback.test.mjs',
  'frame.test.mjs',
  'frames.test.mjs',
  'identity.test.mjs',
  'input.test.mjs',
  'library.test.mjs',
  'lifecycle.test.mjs',
  'lock.test.mjs',
  'metrics.test.mjs',
  'pane.test.mjs',
  'picker.test.mjs',
  'portable.test.mjs',
  'process.test.mjs',
  'recovery.test.mjs',
  'resume.test.mjs',
  'retention.test.mjs',
  'runner.test.mjs',
  'scale2x.test.mjs',
  'schema.test.mjs',
  'settings.test.mjs',
  'slots.test.mjs',
  'sound.test.mjs',
  'startup.test.mjs',
  'storage.test.mjs',
  'transition.test.mjs',
  'ui.test.mjs',
  'v1.test.mjs',
  'video.test.mjs',
  'writer.test.mjs'
]

const ignored = new Set(['.git', '.native', 'node_modules', 'roms', 'saves', 'bios'])
export function suiteInventory(source = root) {
  const paths = [smoke, install, ...serial, ...parallel]
  const remaining = new Set(paths)
  if (remaining.size !== paths.length) throw Error('Duplicate test path in suite inventory')

  function scan(dir) {
    for (const item of readdirSync(join(source, dir), {withFileTypes:true})) {
      const file = join(dir, item.name)
      if (item.isDirectory()) {
        if (!ignored.has(item.name)) scan(file)
      } else if (item.name === 'test.mjs' || item.name.endsWith('.test.mjs')) {
        if (!item.isFile() || !remaining.delete(file)) throw Error('Unexpected test in suite inventory')
      }
    }
  }
  scan('')
  if (remaining.size) throw Error('Missing test in suite inventory')
  return {smoke, install, serial, parallel}
}

function run(...args) {
  const result = spawnSync(process.execPath, ['--experimental-ffi', ...args], {cwd:root, stdio:'inherit'})
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

if (import.meta.main) {
  suiteInventory()
  if (process.argv[2] === 'install') {
    run('--test', install)
  } else {
    run(smoke)
    run('--test', '--test-concurrency=1', ...serial)
    run('--test', ...parallel)
  }
}
