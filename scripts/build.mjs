import {audioOptions, expectedAudioBuild} from '../src/systems/audio-compat.mjs'
import fs from 'node:fs'
import {execFileSync} from 'node:child_process'
import {basename, join} from 'node:path'
import {checksum, fingerprintId} from '../src/contracts/records.mjs'
import {bridgeFlags, bridgeFrameworks, candidateBuild, candidateFlags, candidateFrameworks, cmakeOptions,
  expectedBuild, patchBattery, patchCandidateRestore, patchRestore} from '../src/systems/mgba/compat.mjs'
import {gamepadImage} from '../src/app/supervisor.mjs'
import {hostFlags, hostInputs, gamepadFlags, gamepadInput, audioInputs, stageCandidateInputs, stageNativeInputs, verifyCandidateInputs,
  verifyNativeInputs, verifyStagedCandidateInputs, verifyStagedInputs} from './inputs.mjs'

const linux = process.platform === 'linux'
const targets = Object.freeze({
  abi3: Object.freeze({
    build: expectedBuild,
    patchCore: patchRestore,
    flags: bridgeFlags,
    frameworks: bridgeFrameworks,
    sources: Object.freeze(['bridge.c', 'sound.c']),
    stage: stageNativeInputs,
    verifyStaged: verifyStagedInputs
  }),
  candidate: Object.freeze({
    build: candidateBuild,
    patchCore: patchCandidateRestore,
    flags: candidateFlags,
    frameworks: candidateFrameworks,
    sources: Object.freeze(['bridge-v4.c']),
    stage: stageCandidateInputs,
    verifyStaged: verifyStagedCandidateInputs
  })
})

function cachedArchive(dir, key) {
  if (!fs.lstatSync(dir, {throwIfNoEntry: false})?.isDirectory()) return false
  const file = join(dir, 'mgba_libretro.a')
  const receipt = join(dir, 'receipt.json')
  for (const path of [file, receipt]) {
    const stat = fs.lstatSync(path, {throwIfNoEntry: false})
    if (!stat?.isFile() || stat.nlink !== 1) return false
  }
  if (fs.statSync(receipt).size > 512) return false
  const bytes=fs.readFileSync(file)
  const hash = checksum(bytes)
  return fs.readFileSync(receipt, 'utf8') === JSON.stringify({key, hash}) && bytes
}

export function verifyCache(dir, key) {
  verifyNativeInputs()
  return !!cachedArchive(dir, key)
}

export function verifyCandidateCache(dir, key) {
  verifyCandidateInputs()
  return key === fingerprintId(candidateBuild) && !!cachedArchive(dir, key)
}

function prepareTarget(name, source, stage, native) {
  const spec = targets[name]
  if (!spec) throw Error('Unknown native build target.')
  const {revision, patch} = spec.build
  spec.stage(stage)
  const env = {...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1'}
  for (const key of ['CFLAGS', 'CXXFLAGS', 'CPPFLAGS', 'LDFLAGS', 'CMAKE_TOOLCHAIN_FILE',
    'CMAKE_GENERATOR', 'CMAKE_BUILD_TYPE', 'CC', 'CXX']) delete env[key]
  function run(cmd, ...args) { execFileSync(cmd, args, {stdio: 'inherit', env}) }
  const src = join(stage, 'src')
  const archive = join(stage, 'source.tar')
  fs.mkdirSync(src)
  // Materialize a clean tree every time. Never compile a previously patched
  // checkout or trust the old .ready flag and CMake object directory.
  run('git', '-C', source, 'archive', '--output=' + archive, revision)
  run('tar', 'xf', archive, '-C', src)
  const libretro = join(src, 'src/platform/libretro/libretro.c')
  fs.writeFileSync(libretro, spec.patchCore(fs.readFileSync(libretro, 'utf8')))
  const battery = join(src, 'src/gba/savedata.c')
  fs.writeFileSync(battery, patchBattery(fs.readFileSync(battery, 'utf8')))
  if (checksum(fs.readFileSync(libretro)) !== patch) throw Error('Unexpected restore patch fingerprint')
  spec.verifyStaged(stage)
  const key = fingerprintId(spec.build)
  const cache = join(native, 'core-' + key)
  const dest = join(stage, 'mgba_libretro.a')
  const verified = cachedArchive(cache, key)
  if (verified) {
    fs.writeFileSync(dest,verified,{flag:'wx'})
    console.log('Verified cached mGBA archive', key)
  } else {
    const work = join(stage, 'core')
    run('cmake', '-S', src, '-B', work, ...cmakeOptions)
    run('cmake', '--build', work, '--target', 'mgba_libretro', '--parallel', '6')
    fs.copyFileSync(join(work, 'mgba_libretro.a'), dest)
    const hash = checksum(fs.readFileSync(dest))
    const fresh = join(stage, 'cache')
    fs.mkdirSync(fresh)
    fs.copyFileSync(dest, join(fresh, 'mgba_libretro.a'))
    fs.writeFileSync(join(fresh, 'receipt.json'), JSON.stringify({key, hash}))
    if (!fs.lstatSync(cache, {throwIfNoEntry: false})) fs.renameSync(fresh, cache)
    else console.warn('Ignored a stale native cache. Kept the original for inspection.')
  }
  spec.verifyStaged(stage)
  run('cc', ...spec.flags, '-I' + stage, '-I' + join(src, 'src/platform/libretro'),
    ...spec.sources.map(file => join(stage, file)), dest,
    ...(linux ? ['-lm', '-pthread', '-ldl'] : spec.frameworks.flatMap(framework => ['-framework', framework])), '-o', join(stage, 'bridge.dylib'))
}

export function prepareCore(source, stage, native) {
  prepareTarget('abi3', source, stage, native)
}

export function prepareCandidateCore(source, stage, native) {
  prepareTarget('candidate', source, stage, native)
  const args = linux ? ['-D', '--defined-only', '--format=just-symbols'] : ['-gjU']
  const exports = execFileSync('nm', [...args, join(stage, 'bridge.dylib')], {encoding:'utf8'})
    .trim().split('\n').map(name => linux ? '_' + name : name)
  if (!exports.includes('_gba_build') ||
      exports.some(name => !name.startsWith('_gba_') || name === '_gba_volume'))
    throw Error('Unexpected candidate bridge exports.')
}

// Build in a new private directory. Never install a host or look for a core.
function prepareLibretroHost(header, stage) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || process.argv.length !== 5)
    throw Error('Expected a local libretro header and a new arm64 Mac build directory.')
  const inputs = hostInputs(header)
  fs.mkdirSync(stage,{mode:0o700})
  for (const [name,bytes] of Object.entries(inputs))
    fs.writeFileSync(join(stage,name),bytes,{flag:'wx',mode:0o400})
  hostInputs(header,stage)
  execFileSync('/usr/bin/clang',[...hostFlags,'host.c','-o','libretro-host.dylib'],
    {cwd:stage,stdio:'inherit',env:{PATH:'/usr/bin:/bin',HOME:process.env.HOME,TMPDIR:process.env.TMPDIR}})
}

function stageGamepad(stage) {
  fs.writeFileSync(join(stage, 'main.swift'), gamepadInput(), {flag:'wx'})
  gamepadInput(stage)
  execFileSync('/usr/bin/swiftc', [...gamepadFlags, 'main.swift', '-o', 'gamepad'], {cwd:stage, stdio:'inherit'})
  const file = join(stage, 'gamepad')
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o022) ||
      !(stat.mode & 0o100) || checksum(fs.readFileSync(file)) !== gamepadImage)
    throw Error('Unexpected staged gamepad helper.')
}

// Check sound without an emulator archive or a working output device.
function stageAudio(stage) {
  for (const [name, bytes] of Object.entries(audioInputs()))
    fs.writeFileSync(join(stage, name), bytes, {flag: 'wx'})
  const cc = args => execFileSync('cc', args, {cwd: stage, stdio: 'inherit'})
  const libs = audioOptions.libs ?? []
  cc([...audioOptions.probe, 'audio-probe.c', ...libs, '-o', 'audio-probe'])
  cc([...audioOptions.library, '-DTAMES_AUDIO_INPUTS=' + JSON.stringify(expectedAudioBuild.inputs),
    'audio-build.c', 'sound.c', ...libs, '-o', 'audio.dylib'])
}

function verifyStagedAudio(stage) {
  audioInputs(stage)
  const probe = join(stage, 'audio-probe')
  const stat = fs.lstatSync(probe)
  if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 ||
      (stat.mode & 0o022) || !(stat.mode & 0o100) || fs.realpathSync(probe) !== probe)
    throw Error('Invalid staged audio probe.')
  // A Core Audio query can fail even for a good build. Inspect the binary offline.
  const symbols = execFileSync('nm', ['-g', probe], {encoding: 'utf8'})
  const required = linux ? / U SDL_OpenAudioDevice$/m : / U _AudioObjectGetPropertyData$/m
  if (!(linux ? / T main$/m : / T _main$/m).test(symbols) || !required.test(symbols))
    throw Error('Invalid staged audio probe.')
  const result = execFileSync(process.execPath, ['--experimental-ffi', '--input-type=module', '-e',
    "import {inspectAudioStage} from './src/app/probe.mjs'; " +
    "process.stdout.write(JSON.stringify(await inspectAudioStage(process.argv[1])))",
    basename(stage)], {cwd: join(import.meta.dirname, '..'), timeout: 5000, encoding: 'utf8'})
  if (result !== JSON.stringify(expectedAudioBuild)) throw Error('Invalid audio build report.')
}

// Standalone audio checks use an isolated installation with no emulator.
export function prepareAudio() {
  const native = join(import.meta.dirname, '../.native')
  if (!fs.lstatSync(native, {throwIfNoEntry: false})) fs.mkdirSync(native, {mode: 0o700})
  const st = fs.lstatSync(native)
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077) ||
      fs.realpathSync(native) !== native) throw Error('Unsafe audio directory.')
  if (fs.lstatSync(join(native, 'bridge.dylib'), {throwIfNoEntry: false}))
    throw Error('Rebuild the installed pair with npm run core.')
  const stage = fs.mkdtempSync(join(native, 'build.ab'))
  try {
    stageAudio(stage)
    verifyStagedAudio(stage)
    const probe = join(stage, 'audio-probe')
    // On a failed library rename restore the old probe or undo its first install.
    const target = join(native, 'audio-probe')
    const backup = join(stage, 'previous-probe')
    const previous = fs.lstatSync(target, {throwIfNoEntry: false})
    if (previous) fs.linkSync(target, backup)
    fs.renameSync(probe, target)
    try {
      fs.renameSync(join(stage, 'audio.dylib'), join(native, 'audio.dylib'))
    } catch (error) {
      if (previous) fs.renameSync(backup, target)
      else fs.unlinkSync(target)
      throw error
    }
  } finally {
    fs.rmSync(stage, {force: true, recursive: true})
  }
}

if (import.meta.main) {
  const [source, stage, native] = process.argv.slice(2)
  if (source === '--libretro-host') prepareLibretroHost(stage,native)
  else if (source === '--audio') prepareAudio()
  else if (source === '--legacy') prepareCore(...process.argv.slice(3))
  else {
    stageAudio(stage)
    prepareCandidateCore(source, stage, native)
    if (!linux) stageGamepad(stage)
    verifyStagedAudio(stage)
  }
}
