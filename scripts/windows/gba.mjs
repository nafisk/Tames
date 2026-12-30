import {execFileSync} from 'node:child_process'
import {lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {checksum, fingerprintId} from '../../src/contracts/records.mjs'
import {patchBattery, patchCandidateRestore, windowsGba} from '../../src/systems/mgba/compat.mjs'
import {windowsBuild} from '../../src/systems/registry.mjs'

function read(path, digest) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || !stat.size) throw Error('Invalid GBA build file: '+path)
  const bytes = readFileSync(path)
  if (digest && checksum(bytes) !== digest) throw Error('Changed GBA build file: '+path)
  return bytes
}

// Only WIN05 supplies this private directory, the staged inputs and the plan.
// registerWindowsStage hashes the finished image after the scratch tree is gone.
export function buildWindowsGba(stage, bin, common, {source,build}) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !/^[a-z]:\\/i.test(bin) || bin.includes(';') ||
      fingerprintId(windowsBuild(common,'gba',source)) !== windowsGba || fingerprintId(build) !== windowsGba)
    throw Error('Expected the verified Windows x64 GBA plan.')
  const tools = {}
  for (const name of ['cmake','gcc','mingw32-make','ar','ld']) {
    tools[name] = join(bin,name+'.exe')
    // MSYS2 installs several names for the same executable. Match preflight
    // by checking the regular file and its pinned bytes at the selected name.
    const tool = name === 'cmake' ? source.cmake : common.tools[name]
    if (!lstatSync(tools[name]).isFile() || checksum(readFileSync(tools[name])) !== tool.sha256)
      throw Error('Changed Windows GBA build tool: '+name)
  }
  const dir = join(stage,'inputs/gba'), cwd = join(dir,'work')
  const archive = read(join(dir,'source.tar'),source.sha256)
  const bridge = read(join(dir,'bridge-v4.c'),source.bridge)
  const frame = read(join(dir,'frame.h'),source.frame)
  const header = read(join(dir,'build-info.h'))
  if (header.toString() !== '#define TAMES_BUILD_JSON '+JSON.stringify(JSON.stringify(build))+'\n'+
      '#define TAMES_STATE_VERSION '+build.serialization+'u\n') throw Error('Changed GBA build header.')

  const {SystemRoot} = process.env
  const system = join(SystemRoot,'System32')
  const env = {SystemRoot,PATH:bin+';'+system,ComSpec:join(system,'cmd.exe'),TEMP:cwd,TMP:cwd}
  function run(exe,args,dir = cwd) {
    execFileSync(exe,args,{cwd:dir,env,windowsHide:true,timeout:120000,stdio:['ignore','inherit','inherit']})
  }
  mkdirSync(cwd)
  try {
    const src = join(cwd,'src')
    mkdirSync(src)
    // This pinned git archive has no symlinks. Extract the verified bytes only.
    writeFileSync(join(cwd,'source.tar'),archive,{flag:'wx'})
    run(tools.cmake,['-E','tar','xf','../source.tar'],src)
    for (const [file,patch] of [['src/gba/savedata.c',patchBattery],
      ['src/platform/libretro/libretro.c',patchCandidateRestore]]) {
      const path = join(src,file)
      writeFileSync(path,patch(read(path).toString()))
    }
    // Suppress libretro.h's implicit dllexport in both translation units.
    // The reviewed ABI 4 source is also the exact list of bridge exports.
    const symbols = [...bridge.toString().matchAll(/^(?:int|unsigned|double|void) (gba_\w+)\(/gm)]
    for (const [file,bytes] of [['bridge-v4.c',bridge],['frame.h',frame],['build-info.h',header],
      ['bridge.def','EXPORTS\n'+symbols.map(m => m[1]).sort().join('\n')+'\n']])
      writeFileSync(join(cwd,file),bytes,{flag:'wx'})

    run(tools.cmake,['-S','src','-B','core','-G','MinGW Makefiles',...source.options.cmakeOptions,
      '-DCMAKE_MAKE_PROGRAM='+tools['mingw32-make'],'-DCMAKE_C_COMPILER='+tools.gcc,
      '-DCMAKE_CXX_COMPILER='+tools.gcc,'-DCMAKE_AR='+tools.ar,'-DCMAKE_LINKER='+tools.ld,
      '-DCMAKE_FIND_USE_CMAKE_SYSTEM_PATH=OFF','-DCMAKE_FIND_USE_PACKAGE_REGISTRY=OFF','-DCMAKE_FIND_USE_SYSTEM_PACKAGE_REGISTRY=OFF',
      '-DCMAKE_C_FLAGS=-DRETRO_API=','-DBUILD_LTO=OFF','-DSKIP_GIT=ON'])
    run(tools.cmake,['--build','core','--target','mgba_libretro','--parallel','4'])
    run(tools.gcc,['-std=c11','-m64','-O3','-Wall','-Wextra','-Werror','-DRETRO_API=',
      '-Isrc/src/platform/libretro','-shared','-static-libgcc','-Wl,--no-insert-timestamp',
      '-Wl,--exclude-all-symbols','bridge-v4.c','bridge.def','core/mgba_libretro.a',
      '-lws2_32','-lshlwapi','-lole32','-luuid','-o','bridge.dll'])
    const image = read(join(cwd,'bridge.dll'))
    if (!image.includes(JSON.stringify(build))) throw Error('Missing embedded Windows GBA identity.')
    writeFileSync(join(stage,'images/bridge.dll'),image,{flag:'wx'})
  } finally { rmSync(cwd,{recursive:true,force:true}) }
}
