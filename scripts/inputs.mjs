import {audioFiles, audioOptions, expectedAudioBuild} from '../src/systems/audio-compat.mjs'
import {createHash} from 'node:crypto'
import {lstatSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {abi3Inputs, abi4Inputs, bridgeFlags, bridgeFrameworks, candidateBuild, candidateFlags, candidateFrameworks,
  coreSettings, expectedBuild, gbBuild, gbInputs, gbSettings, patchGbCore,
  patchBattery, patchCandidateRestore, patchRestore} from '../src/systems/mgba/compat.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))

// Keys are stable compiler inputs. Values alone follow the source layout.
export const abi3Files = Object.freeze({
  'bridge.c': 'native/mgba/bridge.c', 'native/frame.h': 'native/mgba/frame.h',
  'sound.c': 'native/audio/sound.c', 'sound.h': 'native/audio/sound.h'
})

export const abi4Files = Object.freeze({
  'bridge-v4.c': 'native/mgba/bridge-v4.c',
  'frame.h': 'native/mgba/frame.h'
})

export const gbFiles = Object.freeze({
  'gb-bridge.c': 'native/mgba/gb-bridge.c',
  'frame.h': 'native/mgba/frame.h'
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

function buildInfoHeader(build) {
  return '#define TAMES_BUILD_JSON ' + JSON.stringify(JSON.stringify(build)) + '\n' +
    '#define TAMES_STATE_VERSION ' + build.serialization + 'u\n'
}

function checked(files, candidate = false) {
  const options = candidate
    ? {bridgeFlags:candidateFlags, bridgeFrameworks:candidateFrameworks}
    : {bridgeFlags, bridgeFrameworks}
  const actual = inputDigest({...files,
    'core.options': JSON.stringify(coreSettings),
    'bridge.options': JSON.stringify(options),
    'battery.patch': patchBattery.toString(), 'restore.patch': patchRestore.toString(),
    ...(candidate && {'candidate.patch': patchCandidateRestore.toString()})
  })
  if (actual !== (candidate ? abi4Inputs : abi3Inputs))
    throw Error('Unexpected ' + (candidate ? 'ABI 4 candidate' : 'ABI 3') + ' source or patch fingerprint')
  return files
}

function readSource(path) {
  if (!lstatSync(path).isFile()) throw Error('Expected a regular native source file')
  return readFileSync(path)
}

export const gamepadFlags = Object.freeze(['-target', 'arm64-apple-macosx13.0', '-module-name', 'TamesGamepad',
  '-O', '-warnings-as-errors', '-framework', 'GameController'])

export function gamepadInput(stage) {
  const bytes = readSource(stage ? join(stage, 'main.swift') : join(root, 'native/gamepad/main.swift'))
  return checkGamepadInput(bytes)
}

export function checkGamepadInput(bytes) {
  if (inputDigest({'main.swift':bytes, 'gamepad.options':JSON.stringify(gamepadFlags)}) !==
      'badd70460236b1c29ae36fb6fd60c9f9ebcb26b9c3fe4cc0538b008f2f95ce2b')
    throw Error('Unexpected gamepad source or flags.')
  return bytes
}

export function audioInputs(stage) {
  const files = {}
  for (const [name, path] of Object.entries(audioFiles))
    files[name] = readSource(stage ? join(stage, name) : join(root, path))
  if (inputDigest({...files, 'audio.options': JSON.stringify(audioOptions)}) !== expectedAudioBuild.inputs)
    throw Error('Unexpected audio fingerprint.')
  return files
}

export function verifyNativeInputs(source = root, paths = abi3Files) {
  const inputs = {}
  for (const id of Object.keys(abi3Files)) inputs[id] = readSource(join(source, paths[id]))
  inputs['build-info.h'] = buildInfoHeader(expectedBuild)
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

export function verifyCandidateInputs(source = root, paths = abi4Files) {
  const inputs = {}
  for (const id of Object.keys(abi4Files)) inputs[id] = readSource(join(source, paths[id]))
  inputs['build-info.h'] = buildInfoHeader(candidateBuild)
  return checked(inputs, true)
}

export function stageCandidateInputs(stage) {
  const files = verifyCandidateInputs()
  for (const [id, bytes] of Object.entries(files)) writeFileSync(join(stage, id), bytes, {flag:'wx'})
}

export function verifyStagedCandidateInputs(stage) {
  const files = {}
  for (const id of [...Object.keys(abi4Files), 'build-info.h']) files[id] = readSource(join(stage, id))
  checked(files, true)
}

function checkedGb(files) {
  const actual = inputDigest({...files, 'core.options': JSON.stringify(gbSettings),
    'libretro.patch': patchGbCore.toString()})
  if (actual !== gbInputs) throw Error('Unexpected GB source or patch fingerprint')
  return files
}

export function verifyGbInputs(source = root, paths = gbFiles) {
  const files = {}
  for (const id of Object.keys(gbFiles)) files[id] = readSource(join(source, paths[id]))
  files['build-info.h'] = buildInfoHeader(gbBuild)
  return checkedGb(files)
}

export function stageGbInputs(stage) {
  for (const [id, bytes] of Object.entries(verifyGbInputs()))
    writeFileSync(join(stage, id), bytes, {flag:'wx'})
}

export function verifyStagedGbInputs(stage) {
  const files = {}
  for (const id of [...Object.keys(gbFiles), 'build-info.h']) files[id] = readSource(join(stage, id))
  checkedGb(files)
}

export function verifyInputs(root) {
  const read=path=>readFileSync(join(root,path),'utf8')
  const node=read('.node-version').trim()
  const pkg=JSON.parse(read('package.json'))
  const {packages}=JSON.parse(read('package-lock.json'))
  const host = process.platform + '-' + process.arch
  if (!['darwin-arm64','linux-x64'].includes(host))
    throw Error('Use arm64 macOS or x64 Linux with matching Node.')
  if (process.versions.node!==node || pkg.engines.node!==node || packages[''].engines.node!==node)
    throw Error('Use the pinned Node version '+node+'.')
  const version=pkg.dependencies['@opentui/core']
  for (const name of ['@opentui/core','@opentui/core-'+host]) {
    const dir='node_modules/'+name
    const installed=JSON.parse(read(dir+'/package.json'))
    if (!/^\d+\.\d+\.\d+$/.test(version) || packages[''].dependencies['@opentui/core']!==version ||
        packages[dir]?.version!==version || !packages[dir]?.integrity || installed.version!==version ||
        installed.name!==name) throw Error('Run npm ci --ignore-scripts in a fresh source folder.')
  }
}

if (import.meta.main) {
  if (process.argv[2] === '--legacy' && process.argv.length === 3) {
    verifyNativeInputs()
  } else if (process.argv.length === 2) {
    audioInputs()
    verifyCandidateInputs()
    if (process.platform === 'darwin') {
      verifyGbInputs()
      gamepadInput()
    }
  } else throw Error('Unexpected inputs check argument.')
  verifyInputs(root)
  // Exercise the actual platform library before replacing a working bridge.
  const {measureEditText}=await import('@opentui/core')
  if (measureEditText('Tames',{widthMethod:'unicode'})!==5) throw Error('OpenTUI failed its startup check.')
}
