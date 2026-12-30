import {execFileSync} from 'node:child_process'
import {constants,copyFileSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {checksum,fingerprintId} from '../../src/contracts/records.mjs'
import {windowsNesInputs} from '../../src/systems/nes.mjs'
import {windowsBuild} from '../../src/systems/registry.mjs'

const archivePin = '79ff1d2274f2607a42b8dbcaeeebd7dcdb9261fef7b5bae6d48e9747c5326a26'
const headerPin = 'a86ec650f65b49cb23ecbab97191d97be2be6d30f66a29d440cc2b89b54ac981'
const hostPin = '109f78a7cbdee1951770e508f99b5d2900d5961750a44b788e2834d955112905'
const include = 'src/drivers/libretro/libretro-common/include'
const link = ['-m64','-shared','-static-libgcc','-Wl,--no-insert-timestamp']
const flags = ['-std=gnu11','-m64','-O2','-D__LIBRETRO__','-DPATH_MAX=1024','-DFCEU_VERSION_NUMERIC=9901',
  '-DFRONTEND_SUPPORTS_RGB888','-DHAVE_NTSC_FILTER','-Isrc/ntsc','-Isrc/drivers/libretro','-I'+include,'-Isrc',
  '-include','revision.h']

function verified(path,pin) {
  if (!lstatSync(path).isFile()) throw Error('Expected a regular NES input.')
  const bytes = readFileSync(path)
  if (checksum(bytes) !== pin) throw Error('Changed NES input: '+path)
  return bytes
}

// Match the pinned Makefile.common with NTSC and 32-bit video, without HD
// packs. Never evaluate the archive's make rules or run a Git command.
export function stageNesSources(path,cwd) {
  const archive = verified(path,archivePin)
  const sources = []
  // This single pinned, uncompressed git archive uses short ASCII paths.
  // Ignore directories and metadata, never restore link or mode records.
  for (let i=0; i<archive.length && archive[i];) {
    const header = archive.subarray(i,i+512)
    const size = parseInt(header.toString('ascii',124,136),8)
    const name = header.toString('ascii',0,header.indexOf(0))
    const data = archive.subarray(i+512,i+512+size)
    i += 512 + Math.ceil(size/512)*512
    if (header[156] !== 48 || !name.startsWith('src/')) continue
    if (!/^src\/(?:[\w+-][\w.+-]*\/)*[\w+-][\w.+-]*$/.test(name)) throw Error('Unexpected NES source name.')
    const file = join(cwd,name)
    mkdirSync(dirname(file),{recursive:true})
    writeFileSync(file,data,{flag:'wx'})
    // Only excluded HD pack codecs use this assembler-heavy CRC. iNES uses src/crc32.c.
    if (name === 'src/drivers/libretro/libretro-common/encodings/encoding_crc32.c') continue
    if (name.endsWith('.c') && !/\/(hdpack\/|formats\/|streams\/trans_stream|encodings\/encoding_deflate)/.test(name))
      sources.push(name)
  }
  verified(join(cwd,include,'libretro.h'),headerPin)
  if (checksum(sources.sort().join('\n')+'\n') !== 'a6a9701741f0f682856afd9d8bd6e452b7d9b172941b1178ada201d905903f77')
    throw Error('Unexpected FCEUmm source list.')
  return sources
}

// Called after WIN02 preflight and staging, before the registration is sealed.
// Keep temporary objects outside the inventory. Publish only the two DLLs.
export function buildWindowsNes(stage,bin,common,{source,build}) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !/^[a-z]:\\/i.test(stage) ||
      !/^[a-z]:\\/i.test(bin) || bin.includes(';') || source.sha256 !== archivePin ||
      source.host !== hostPin || source.header !== headerPin ||
      fingerprintId(build) !== fingerprintId(windowsBuild(common,'nes',source)))
    throw Error('Expected verified Windows NES inputs.')
  verified(import.meta.filename,windowsNesInputs)
  verified(process.execPath,common.tools.node.sha256)
  for (const name of ['gcc','ld','ar','mingw32-make'])
    verified(join(bin,name+'.exe'),common.tools[name].sha256)
  const dir = join(stage,'inputs/nes')
  const host = verified(join(dir,'host.c'),hostPin)
  const cwd = mkdtempSync(join(dir,'build-'))
  let failure
  try {
    const {SystemRoot} = process.env
    const env = {SystemRoot,PATH:bin+';'+join(SystemRoot,'System32'),TEMP:cwd,TMP:cwd}
    const run = (name,args) => execFileSync(join(bin,name+'.exe'),args,{
      cwd,env,windowsHide:true,timeout:300000,stdio:['ignore','inherit','inherit']
    })
    const sources = stageNesSources(join(dir,'source.tar'),cwd)
    writeFileSync(join(cwd,'host.c'),host,{flag:'wx'})
    writeFileSync(join(cwd,'revision.h'),'#define GIT_VERSION " '+build.revision+'"\n',{flag:'wx'})
    run('gcc',['-std=c11','-O2','-Wall','-Wextra','-Werror','-I'+include,...link,'host.c','-o','libretro-host.dll'])

    // Short object names keep both the linker command and Windows paths bounded.
    const objects = sources.map((_,i) => i+'.o')
    const rules = sources.map((file,i) => objects[i]+': '+file+'\n\tgcc.exe '+flags.join(' ')+' -c $< -o $@\n')
    writeFileSync(join(cwd,'core.mk'),'all: '+objects.join(' ')+'\n'+rules.join(''),{flag:'wx'})
    run('mingw32-make',['-rR','-s','-j4','-f','core.mk','all'])
    run('gcc',[...link,...objects,'-o','fceumm.dll'])
    const images = {}
    for (const name of ['libretro-host.dll','fceumm.dll']) {
      const path = join(cwd,name)
      const stat = lstatSync(path)
      if (!stat.isFile() || !stat.size) throw Error('Missing NES image.')
      images[name] = checksum(readFileSync(path))
      copyFileSync(path,join(stage,'images',name),constants.COPYFILE_EXCL)
    }
    return images
  } catch (error) {
    failure = error
    throw error
  } finally {
    try { rmSync(cwd,{recursive:true,force:true,maxRetries:3,retryDelay:100}) }
    catch (error) {
      if (!failure) throw error
      console.error('NES scratch cleanup failed.',error)
    }
  }
}
