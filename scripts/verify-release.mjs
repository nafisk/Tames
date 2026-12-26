// Run from a clean, full local clone. Never install over the working player.
import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import {homedir, tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {expectedBuild} from '../native/compat.mjs'

const root=resolve(import.meta.dirname,'..')
let scratch, home, source
const mgba=join(homedir(),'Developer','termgba-mgba')
const env={
  PATH:process.env.PATH, GIT_ALLOW_PROTOCOL:'file', GIT_NO_LAZY_FETCH:'1', GIT_NO_REPLACE_OBJECTS:'1',
  GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1',
  npm_config_cache:process.env.npm_config_cache || join(homedir(),'.npm'),
  npm_config_offline:'true', npm_config_update_notifier:'false'
}
let stage='source checks'
class Failure extends Error {}
function run(cwd, command, ...args) {
  const result=spawnSync('/usr/bin/sandbox-exec',['-p','(version 1)(allow default)(deny network*)',
    command,...args],{cwd,env,encoding:'utf8',timeout:1200000,maxBuffer:32<<20})
  // Tool output can contain absolute paths, local settings or fixture payloads.
  // Report only stage names, numeric results and the source revision.
  if (result.error || result.status!==0)
    throw new Failure(result.error?.code ?? result.signal ?? 'exit '+result.status)
  return result.stdout.trim()
}
function check(label, command, ...args) {
  stage=label
  console.log('Checking '+stage)
  return run(source,command,...args)
}

function inspectFiles() {
  const files=run(source,'git','ls-files','-z').split('\0').filter(Boolean)
  for (const file of files) {
    if (!/^(?:\.node-version|\.gitignore|package(?:-lock)?\.json|.+\.(?:[ch]|m?js|md|html|py|sh))$/.test(file)
      || /(^|\/)(?:\.env|\.native|node_modules|roms|bios|saves)(?:[./]|$)/i.test(file))
      throw new Failure('unexpected source file')
    const path=join(source,file)
    if (!fs.lstatSync(path).isFile()) throw new Failure('unexpected link or special file')
    const data=fs.readFileSync(path)
    const content=new TextDecoder('utf-8',{fatal:true}).decode(data)
    if (data.includes(0) || content.includes(homedir()+'/') ||
        /-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:gh[pousr]_|github_pat_)[a-zA-Z0-9_]{30,}|npm_[a-zA-Z0-9]{36}/.test(content))
      throw new Failure('inspect source for binary or private material')
  }
  console.log(files.length+' tracked text files')
}

// Use explicit files so a changed npm glob cannot silently lose a suite.
// The v1 process detector must run apart from concurrent CLI tests.
function suites() {
  const serial='legacy migration launch save-failure switch host console-menu'.split(' ')
  const required=('adapter bindings build cartridge catalog cli clock controls demo display doctor '+
    'fallback frame frames identity input library lifecycle lock metrics pane picker portable process '+
    'recovery resume retention runner scale2x schema settings slots sound startup storage transition '+
    'ui v1 video writer').split(' ')
  const files=fs.readdirSync(source).filter(name=>name.endsWith('.test.mjs'))
  const isolated=serial.map(name=>name+'.test.mjs')
  if (![...serial,...required].every(name=>files.includes(name+'.test.mjs')))
    throw new Failure('missing required test file')
  return [isolated,files.filter(name=>!isolated.includes(name))]
}

function count(label,command,...args) {
  const tests=check(label,command,...args)
  const passed=Number(tests.match(/(?:ℹ|#) pass (\d+)/)?.[1])
  if (!passed || /(?:ℹ|#) (?:skipped|todo|fail) [1-9]/.test(tests))
    throw new Failure('incomplete test run')
  return passed
}

try {
  scratch=fs.mkdtempSync(join(tmpdir(),'tames-check-'))
  home=join(scratch,'home')
  source=join(scratch,'source')
  Object.assign(env,{HOME:home,TMPDIR:scratch,TAMES_HOME:join(home,'data'),TERMGBA_HOME:join(home,'data')})
  fs.mkdirSync(join(home,'Developer'),{recursive:true})
  if (run(root,'git','status','--porcelain')) throw new Failure('commit changes before verification')
  const revision=run(root,'git','rev-parse','HEAD')
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Failure('invalid revision')
  console.log('Tames '+revision)
  if (run(mgba,'git','rev-parse','HEAD')!==expectedBuild.revision)
    throw new Failure('prepare the pinned mGBA checkout')
  fs.symlinkSync(mgba,join(home,'Developer','termgba-mgba'))
  env.SDKROOT=run(root,'xcrun','--sdk','macosx','--show-sdk-path')
  run(root,'git','clone','--quiet','--local','--no-hardlinks','--no-checkout','--',root,source)
  run(source,'git','checkout','--quiet','--detach',revision)
  inspectFiles()
  const [serial,other]=suites()
  check('npm ci offline','npm','ci','--offline','--ignore-scripts','--no-audit','--no-fund')
  check('original OpenTUI scenes','node','--experimental-ffi','test.mjs')
  check('npm run build','npm','run','build')
  check('npm run core','npm','run','core')
  for (const name of ['tames','termgba']) {
    const report=JSON.parse(check(name+' doctor --json','.native/bin/'+name,'doctor','--json'))
    if (report.version!==1 || report.build.status!=='ready' || report.build.abi!==expectedBuild.abi ||
        report.build.revision!==expectedBuild.revision.slice(0,12)) throw new Failure('wrong candidate')
  }
  const node=['node','--experimental-ffi','--test','--test-reporter=tap']
  const first=count('legacy and launch tests',...node,'--test-concurrency=1',...serial)
  const rest=count('remaining root tests',...node,...other)
  console.log((first+rest)+' tests passed across '+(serial.length+other.length)+' files')
  count('npm run test:install','npm','run','test:install')
  check('npm run test:pcm','npm','run','test:pcm')
  for (const script of ['kitty-pty.py','fixtures/host-pty.py','fixtures/pane-pty.py',
    'fixtures/pane-pty.py --home','fixtures/pane-pty.py --library',
    'fixtures/matrix-pty.py','fixtures/library-pty.py','fixtures/candidate-pty.py','fixtures/upgrade-pty.py'])
    check(script,'python3',...script.split(' '))
  check('blocked terminal','node','--experimental-ffi','docs/measure.mjs','--stall')
  console.log('Automated checks passed. Verify live hardware and upgrades separately.')
} catch (error) {
  const detail=error instanceof Failure ? error.message :
    /^[A-Z_]+$/.test(error.code) ? error.code : 'invalid input or output'
  console.error('Failed at '+stage+' ('+detail+')')
  process.exitCode=1
} finally {
  if (scratch) try { fs.rmSync(scratch,{recursive:true,force:true}) }
  catch { console.error('Could not remove the temporary verification directory.'); process.exitCode=1 }
}
