import fs from 'node:fs'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {checksum, fingerprintId} from '../storage/schema.mjs'
import {cmakeOptions, expectedBuild, patchBattery, patchRestore} from './compat.mjs'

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

export const verifyCache=(dir,key)=>!!cachedArchive(dir,key)

export function prepareCore(source, stage, native) {
  const {revision, serialization} = expectedBuild
  const env = {...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1'}
  for (const name of ['CFLAGS', 'CXXFLAGS', 'CPPFLAGS', 'LDFLAGS', 'CMAKE_TOOLCHAIN_FILE',
    'CMAKE_GENERATOR', 'CMAKE_BUILD_TYPE', 'CC', 'CXX']) delete env[name]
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
  const build = {...expectedBuild, patch: checksum(fs.readFileSync(libretro))}
  const key = fingerprintId(build)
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
  fs.writeFileSync(join(stage, 'build-info.h'),
    '#define TAMES_BUILD_JSON ' + JSON.stringify(JSON.stringify(build)) + '\n' +
    '#define TAMES_STATE_VERSION ' + serialization + 'u\n')
}

if (import.meta.main) prepareCore(...process.argv.slice(2))
