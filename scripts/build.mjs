import fs from 'node:fs'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {checksum, fingerprintId} from '../src/contracts/records.mjs'
import {bridgeFlags, bridgeFrameworks, candidateBuild, candidateFrameworks, cmakeOptions,
  expectedBuild, patchBattery, patchRestore} from '../src/systems/mgba/compat.mjs'
import {stageCandidateInputs, stageNativeInputs, verifyCandidateInputs, verifyNativeInputs,
  verifyStagedCandidateInputs, verifyStagedInputs} from './inputs.mjs'

const targets = Object.freeze({
  abi3: Object.freeze({
    build: expectedBuild,
    frameworks: bridgeFrameworks,
    sources: Object.freeze(['bridge.c', 'sound.c']),
    stage: stageNativeInputs,
    verifyStaged: verifyStagedInputs
  }),
  candidate: Object.freeze({
    build: candidateBuild,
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
  return fs.readFileSync(receipt, 'utf8') === JSON.stringify({key, hash: checksum(bytes)}) && bytes
}

export function verifyCache(dir, key) {
  verifyNativeInputs()
  return !!cachedArchive(dir, key)
}

export function verifyCandidateCache(dir, key) {
  verifyCandidateInputs()
  return !!cachedArchive(dir, key)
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
  fs.writeFileSync(libretro, patchRestore(fs.readFileSync(libretro, 'utf8')))
  const battery = join(src, 'src/gba/savedata.c')
  fs.writeFileSync(battery, patchBattery(fs.readFileSync(battery, 'utf8')))
  if (checksum(fs.readFileSync(libretro)) !== patch) throw Error('Unexpected restore patch fingerprint')
  spec.verifyStaged(stage)
  const key = fingerprintId(spec.build)
  const cache = join(native, 'core-' + key)
  const dest = join(stage, 'mgba_libretro.a')
  const verified=cachedArchive(cache,key)
  if (verified) {
    fs.writeFileSync(dest,verified,{flag:'wx'})
    console.log('Verified cached mGBA archive', key)
  } else {
    const work = join(stage, 'core')
    run('cmake', '-S', src, '-B', work, ...cmakeOptions)
    run('cmake', '--build', work, '--target', 'mgba_libretro', '--parallel', '6')
    fs.copyFileSync(join(work, 'mgba_libretro.a'), dest)
    const fresh = join(stage, 'cache')
    fs.mkdirSync(fresh)
    fs.copyFileSync(dest, join(fresh, 'mgba_libretro.a'))
    fs.writeFileSync(join(fresh, 'receipt.json'), JSON.stringify({key, hash: checksum(fs.readFileSync(dest))}))
    if (!fs.lstatSync(cache, {throwIfNoEntry: false})) fs.renameSync(fresh, cache)
    else console.warn('Ignored a stale native cache. Kept the original for inspection.')
  }
  spec.verifyStaged(stage)
  run('cc', ...bridgeFlags, '-I' + stage, '-I' + join(src, 'src/platform/libretro'),
    ...spec.sources.map(file => join(stage, file)), dest,
    ...spec.frameworks.flatMap(framework => ['-framework', framework]), '-o', join(stage, 'bridge.dylib'))
}

export function prepareCore(source, stage, native) {
  prepareTarget('abi3', source, stage, native)
}

export function prepareCandidateCore(source, stage, native) {
  prepareTarget('candidate', source, stage, native)
}

if (import.meta.main) {
  if (process.argv[2] === '--candidate') prepareCandidateCore(...process.argv.slice(3))
  else prepareCore(...process.argv.slice(2))
}
