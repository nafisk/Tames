import fs from 'node:fs'
import {execFileSync} from 'node:child_process'
import {hash} from 'node:crypto'
import {dirname, join, resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {candidateBuild} from '../../src/systems/mgba/compat.mjs'
import {v2Registry} from '../../src/systems/registry.mjs'
import {gamepadImage} from '../../src/app/supervisor.mjs'
import {verifyInputs} from '../inputs.mjs'
import {layoutAt, recordedStep} from '../verify-layout.mjs'

export const root = resolve(import.meta.dirname, '../..')
export const sha256 = file => hash('sha256', fs.readFileSync(file))
export const run = (cmd, args, opts = {}) => execFileSync(cmd, args,
  {cwd:root, encoding:'utf8', ...opts}).trim()

export function scratch(work) {
  const temp = fs.mkdtempSync(join(tmpdir(), 'tames-'))
  try { return work(temp) }
  finally { fs.rmSync(temp, {recursive:true, force:true}) }
}

const nodeName = 'node-v26.13.0-darwin-arm64'
export const nodeURL = 'https://nodejs.org/dist/v26.13.0/' + nodeName + '.tar.gz'
export const archiveHash = 'd38bd5e5a2ddce6bbb5ce45e46e208337da4d51fffe611e567fd32073d6439f6'

function runtime(out, tmp, fetch) {
  if (process.platform === 'linux') {
    fs.copyFileSync(process.execPath, join(out, 'node'))
    return
  }
  const archive = join(tmp, 'node.tar.gz')
  if (process.env.TAMES_NODE_ARCHIVE) fs.copyFileSync(process.env.TAMES_NODE_ARCHIVE, archive)
  else if (fetch) run('/usr/bin/curl', ['--fail','--silent','--show-error','--proto','=https',
    '-o',archive,nodeURL])
  else throw Error('Set TAMES_NODE_ARCHIVE or pass --fetch-runtime to download the pinned Node archive.')
  if (sha256(archive) !== archiveHash) throw Error('Unexpected Node archive checksum.')
  run('/usr/bin/tar', ['xzf',archive,'-C',tmp,nodeName + '/bin/node',nodeName + '/LICENSE'])
  fs.copyFileSync(join(tmp,nodeName,'bin/node'), join(out,'node'))
  fs.copyFileSync(join(tmp,nodeName,'LICENSE'), join(out,'NODE-LICENSE'))
}

export function bundle(out, fetch = false) {
  verifyInputs(root)
  const copy = file => {
    const path = join(root,file)
    if (!fs.lstatSync(path).isFile()) throw Error('Expected regular file ' + file)
    fs.mkdirSync(dirname(join(out,file)), {recursive:true})
    fs.copyFileSync(path,join(out,file))
  }
  const {retained, added} = layoutAt(recordedStep)
  for (const file of [...retained, ...added])
    if (file.startsWith('src/') && /\.m?js$/.test(file)) copy(file)
  const native = ['audio-probe','tty-probe','legacy-owner','audio.dylib','bridge.dylib']
  if (v2Registry.has('gb')) native.push('gb-bridge.dylib')
  if (process.platform === 'linux') native.push('storage.so')
  if (process.platform === 'darwin') {
    copy('.native/gamepad')
    if (sha256(join(out, '.native/gamepad')) !== gamepadImage) throw Error('Unexpected gamepad helper.')
  }
  for (const name of native) copy('.native/' + name)
  fs.chmodSync(join(out,'.native'),0o700)
  for (const file of ['terminal.mjs','package.json','package-lock.json','.node-version']) copy(file)
  scratch(tmp => runtime(out,tmp,fetch))
  run('npm',['ci','--offline','--ignore-scripts','--no-fund','--no-audit','--no-bin-links'], {cwd:out})
  fs.rmSync(join(out,'node_modules/.package-lock.json'),{force:true})
  verifyInputs(out)
  const source = join(process.env.HOME,'Developer/termgba-mgba')
  fs.writeFileSync(join(out,'MGBA-LICENSE'),run('git',['-C',source,'show',candidateBuild.revision + ':LICENSE']) + '\n')
  fs.writeFileSync(join(out,'tames'), [
    '#!/bin/sh', 'set -eu', 'file=$(/usr/bin/readlink -f "$0")',
    'dir=$(/usr/bin/dirname "$file")', 'exec "$dir/node" --experimental-ffi "$dir/terminal.mjs" "$@"', ''
  ].join('\n'), {mode:0o755})
  checkPlayer(out)
}

export function checkPlayer(out) {
  scratch(home => {
    const env = {HOME:home, PATH:'/usr/bin:/bin', SDL_AUDIODRIVER:'dummy'}
    const exec = (cmd, ...args) => run(join(out,cmd),args,{env,cwd:out,timeout:15000})
    if (exec('node','-p','process.versions.node') !== fs.readFileSync(join(out,'.node-version'),'utf8').trim())
      throw Error('Incorrect bundled Node version.')
    exec('node','--input-type=module','-e',
      'import {measureEditText} from "@opentui/core"; if (measureEditText("Tames",{widthMethod:"unicode"}) !== 5) process.exit(1)')
    const info = JSON.parse(exec('tames','doctor','--json'))
    if (info.build?.status !== 'ready' || Object.values(info.builds).some(b => b.status !== 'ready') ||
        !['available','no-output'].includes(info.audio?.status))
      throw Error('Bundled player failed doctor. Rebuild with npm run core.')
  })
}

if (import.meta.main) {
  const destination = resolve(process.argv[2])
  fs.mkdirSync(destination)
  bundle(destination)
}
