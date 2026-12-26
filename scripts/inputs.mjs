import {createHash} from 'node:crypto'
import {lstatSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {abi3Inputs, bridgeFlags, bridgeFrameworks, coreSettings, expectedBuild,
  patchBattery, patchRestore} from '../src/systems/mgba/compat.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))

// Keys are stable compiler inputs. Values alone follow the source layout.
export const abi3Files = Object.freeze({
  'bridge.c': 'native/mgba/bridge.c', 'native/frame.h': 'native/mgba/frame.h',
  'sound.c': 'native/audio/sound.c', 'sound.h': 'native/audio/sound.h'
})

export function inputDigest(inputs) {
  const hash = createHash('sha256')
  const size = Buffer.alloc(4)
  for (const id of Object.keys(inputs).sort()) {
    for (const value of [id, inputs[id]]) {
      size.writeUInt32BE(Buffer.byteLength(value))
      hash.update(size).update(value)
    }
  }
  return hash.digest('hex')
}

function checked(files) {
  const actual = inputDigest({...files,
    'core.options': JSON.stringify(coreSettings),
    'bridge.options': JSON.stringify({bridgeFlags, bridgeFrameworks}),
    'battery.patch': patchBattery.toString(), 'restore.patch': patchRestore.toString()
  })
  if (actual !== abi3Inputs) throw Error('Unexpected ABI 3 source or patch fingerprint')
  return files
}

function readSource(path) {
  if (!lstatSync(path).isFile()) throw Error('Expected a regular native source file')
  return readFileSync(path)
}

export function verifyNativeInputs(source = root, paths = abi3Files) {
  const inputs = {}
  for (const id of Object.keys(abi3Files)) inputs[id] = readSource(join(source, paths[id]))
  inputs['build-info.h'] = '#define TAMES_BUILD_JSON ' + JSON.stringify(JSON.stringify(expectedBuild)) + '\n' +
    '#define TAMES_STATE_VERSION ' + expectedBuild.serialization + 'u\n'
  return checked(inputs)
}

// Use a private copy for quoted includes as well as translation units.
// This preserves the original bridge's literal "native/frame.h" include.
export function stageNativeInputs(stage) {
  const files = verifyNativeInputs()
  mkdirSync(join(stage, 'native'))
  for (const [id, bytes] of Object.entries(files)) writeFileSync(join(stage, id), bytes, {flag:'wx'})
}

export function verifyStagedInputs(stage) {
  const files = {}
  for (const id of [...Object.keys(abi3Files), 'build-info.h']) files[id] = readSource(join(stage, id))
  checked(files)
}

export function verifyInputs(root) {
  const read=path=>readFileSync(join(root,path),'utf8')
  const node=read('.node-version').trim()
  const pkg=JSON.parse(read('package.json'))
  const {packages}=JSON.parse(read('package-lock.json'))
  if (process.platform!=='darwin' || process.arch!=='arm64')
    throw Error('Use an Apple silicon Mac and arm64 Node.')
  if (process.versions.node!==node || pkg.engines.node!==node || packages[''].engines.node!==node)
    throw Error('Use the pinned Node version '+node+'.')
  const version=pkg.dependencies['@opentui/core']
  for (const name of ['@opentui/core','@opentui/core-darwin-arm64']) {
    const dir='node_modules/'+name
    const installed=JSON.parse(read(dir+'/package.json'))
    if (!/^\d+\.\d+\.\d+$/.test(version) || packages[''].dependencies['@opentui/core']!==version ||
        packages[dir]?.version!==version || !packages[dir]?.integrity || installed.version!==version ||
        installed.name!==name) throw Error('Run npm ci --ignore-scripts in a fresh source folder.')
  }
}

if (import.meta.main) {
  verifyNativeInputs()
  verifyInputs(root)
  // Exercise the actual platform library before replacing a working bridge.
  const {measureEditText}=await import('@opentui/core')
  if (measureEditText('Tames',{widthMethod:'unicode'})!==5) throw Error('OpenTUI failed its startup check.')
}
