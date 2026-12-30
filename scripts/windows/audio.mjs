import {execFileSync} from 'node:child_process'
import {lstatSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {checksum} from '../../src/contracts/records.mjs'
import {windowsAudioBuild} from '../../src/systems/audio-compat.mjs'

const root = join(import.meta.dirname,'../..')
const flags = ['-std=c11','-m64','-O2','-Wall','-Wextra','-Werror','-shared',
  '-Wl,--no-insert-timestamp','-static-libgcc']
const link = ['audio.c','audio-build.c','audio.def','-lole32','-luuid','-o','../../images/audio.dll']

function read(path) {
  if (!lstatSync(path).isFile()) throw Error('Expected a regular Windows audio input.')
  return readFileSync(path)
}

// Keep the already-pinned Darwin and Linux sources byte-identical. The v2
// platform alternatives are flat. Pin both the original and resulting mixer,
// including the two device calls inserted at the existing lifecycle seams.
function mixer(source) {
  return source.toString().replace('#include <sched.h>\n','')
    .replace(/^#ifn?def __linux__\n[\s\S]*?^#endif$/gm, block => {
      if (block.includes('SDL_CloseAudioDevice')) return '    close_device();'
      if (block.includes('SDL_OpenAudioDevice')) return [
        '    if (start_device(sample_rate)) return -1;',
        '    sink = kind;',
        '    return 0;'
      ].join('\n')
      return ''
    })
}

export function windowsAudioInputs(inputDigest) {
  const files = {}
  for (const name of ['sound.c','sound.h','audio-build.c'])
    files[name] = read(join(root,'native/audio/v2',name))
  for (const name of ['audio.c','audio-probe.c'])
    files[name] = read(join(root,'native/windows',name))
  files['mixer.inc'] = mixer(files['sound.c'])
  const declarations = files['sound.h'].toString().matchAll(/^(?:int|unsigned|void|double) (sound_\w+)\(/gm)
  const names = [...declarations].map(match => match[1])
  files['audio.def'] = 'EXPORTS\n' + [...names,'sound_endpoint'].sort().join('\n') + '\n'
  const inputs = inputDigest({...files,'audio.options':JSON.stringify({flags,link})})
  if (inputs !== windowsAudioBuild.inputs) throw Error('Unexpected Windows audio fingerprint.')
  return files
}

export function buildWindowsAudio(stage,bin,common,put,inputDigest) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || common.target !== 'win32-x64' ||
      common.common !== 'verified' || !/^[a-z]:\\/i.test(bin) || bin.includes(';'))
    throw Error('Expected the verified Windows x64 compiler directory.')
  for (const name of ['gcc','ld','ar']) {
    if (checksum(read(join(bin,name+'.exe'))) !== common.tools[name].sha256)
      throw Error('Changed Windows audio build tool: ' + name)
  }
  const files = windowsAudioInputs(inputDigest)
  for (const [name,bytes] of Object.entries(files)) put('inputs/audio/'+name,bytes)
  const cwd = join(stage,'inputs/audio'), {SystemRoot} = process.env
  for (const [name,bytes] of Object.entries(files))
    if (!read(join(cwd,name)).equals(Buffer.from(bytes))) throw Error('Changed staged audio input.')
  execFileSync(join(bin,'gcc.exe'),[...flags,
    '-DTAMES_AUDIO_INPUTS='+JSON.stringify(windowsAudioBuild.inputs),...link],{
    cwd,windowsHide:true,timeout:30000,env:{SystemRoot,PATH:bin+';'+join(SystemRoot,'System32'),TEMP:cwd,TMP:cwd}
  })
  const bytes = read(join(stage,'images/audio.dll'))
  if (!bytes.length) throw Error('Empty Windows audio library.')
  return {...windowsAudioBuild,digest:checksum(bytes),probe:'sound_endpoint'}
}
