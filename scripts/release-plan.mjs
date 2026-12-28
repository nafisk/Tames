// Exercise the installed player. Keep physical device checks out of unattended runs.
import {createHash} from 'node:crypto'
import {lstatSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {layoutAt, recordedStep} from './verify-layout.mjs'
import {suiteInventory} from './suites.mjs'

const root = join(import.meta.dirname,'..')
const node = (file,...args) => ['node','--experimental-ffi',file,...args]
const pty = (name,...args) => ['python3','-B','tests/fixtures/'+name+'-pty.py',...args]
const measure = (...args) => node('tools/checks/measure.mjs',...args)
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

const baseInstalled = [
  ['python3','-B','tools/checks/kitty-pty.py'],
  pty('host'), pty('pane'), pty('pane','--home'), pty('pane','--library'),
  pty('matrix'), pty('library'), pty('candidate'), pty('upgrade'),
  pty('settings'), pty('import'), pty('pane','--candidate-focus'), pty('matrix','--candidate-focus'),
  node('tests/fixtures/phase-0.mjs'), measure('--stall'), measure('--play')
]
const baseHardware = [
  pty('matrix','--live'), measure('--stall','--device'),
  ['.native/check-pcm','--device'], ['.native/check-pcm-v2','--device'], ['npm','run','test:audio'],
  ['caffeinate','-i','npm','run','test:audio','--','--endurance']
]

export function releaseCommands(systems) {
  if (systems.join(',') === 'gba') return {installed: baseInstalled, hardware: baseHardware}
  if (systems.join(',') !== 'gba,gbc,gb') throw Error('Unreviewed system list')
  const installed = [...baseInstalled], hardware = [...baseHardware]
  for (const id of systems.slice(1)) {
    installed.push(pty('matrix',id), pty('matrix','--candidate-focus',id),
      measure('--stall',id), measure('--play',id))
    hardware.push(pty('matrix','--live',id), measure('--stall','--device',id),
      ['npm','run','test:audio','--',id],
      ['caffeinate','-i','npm','run','test:audio','--','--endurance',id])
  }
  installed.push(pty('switch'))
  return {installed, hardware}
}

// A scheduler that reports its own rate can make a slow core look healthy.
// Check the controller's windows against the hardware clock and bound their
// sum by the time spent in the child, measured here in the release process.
export function playWindows(output, duration, expectedAbi, expectedSystem = 'gba') {
  const windows = output.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))
    .filter(row => row.speed !== undefined)
  if (windows.length !== 2 || windows[0].speed !== 1 || windows[1].speed !== 4)
    throw Error('Missing play window')
  let total = 0
  for (const {system,abi,speed,frames,elapsed,active} of windows) {
    if (system !== expectedSystem) throw Error('Wrong play system')
    if (!Number.isInteger(abi) || abi !== expectedAbi) throw Error('Wrong player ABI')
    const perMs = speed * (system === 'gba' ? 16777216/280896000 :
      system === 'gb' ? 4194304/70224000 : 8388608/140448000)
    if (!Number.isSafeInteger(frames) || !Number.isFinite(elapsed) || elapsed < 60000 ||
        !Number.isFinite(active) || active < 60000 || Math.abs(active / elapsed - 1) > .01 ||
        Math.abs(frames / (elapsed * perMs) - 1) > .01 ||
        Math.abs(frames / (active * perMs) - 1) > .01) throw Error('Unexpected frame rate')
    total += elapsed
  }
  if (!Number.isFinite(duration) || total > duration) throw Error('Play windows exceed wall time')
  return windows
}

// Derive the expected files from the reviewed layout, never from whichever
// scripts happen to be present. Include helpers, generators and their inputs.
export function inventory(source = root, systems = ['gba']) {
  const {installed, hardware} = releaseCommands(systems)
  const suites = suiteInventory(source)
  const {retained,added} = layoutAt(recordedStep)
  const files = [...retained,...added].filter(file => !file.endsWith('.md')).sort()
  const inputs = files.map(file => {
    const path = join(source,file)
    if (!lstatSync(path).isFile()) throw Error('Invalid release input')
    return [file,digest(readFileSync(path))]
  })
  // These three PTYs run under the CLI, lifecycle and stall drivers.
  const covered = new Set(['tests/fixtures/inspection-pty.py','tests/fixtures/shutdown-pty.py',
    'tests/fixtures/stall-pty.py', ...installed.flat()])
  // The Linux adapter runs separately on x64 with SDL dummy output.
  covered.add('tests/fixtures/linux-pty.py')
  // The two extra profiles are prerequisites for running this driver.
  if (systems.length === 1) covered.add('tests/fixtures/switch-pty.py')
  if (files.some(file => file.endsWith('-pty.py') && !covered.has(file)))
    throw Error('Missing terminal check')
  const plan = {systems,suites,installed,hardware,inputs}
  return {...plan,sha256:digest(JSON.stringify(plan))}
}
