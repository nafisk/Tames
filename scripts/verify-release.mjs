// Run from a clean, full local clone. Never install over the working player.
import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import {homedir, tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {candidateBuild as expectedBuild, gbBuild} from '../src/systems/mgba/compat.mjs'
import {verifyCandidateInputs, verifyGbInputs, verifyNativeInputs} from './inputs.mjs'
import {countResults} from './suites.mjs'
import {inventory, playWindows} from './release-plan.mjs'
import {sourcePath} from './verify-layout.mjs'
import {v2Registry} from '../src/systems/registry.mjs'

// This list is reviewed separately from the systems the player registers.
export const expectedSystems = Object.freeze(['gba','gbc','gb'])
export function verifySystems(ids = v2Registry.ids) {
  if (ids.length !== expectedSystems.length || ids.some((id, index) => id !== expectedSystems[index]))
    throw new Failure('registered systems differ from the release recipe')
}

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
  // Only name failed suites if the reporter matches a reviewed path.
  if (result.error || result.status!==0) {
    const failure = new Failure(result.error?.code ?? result.signal ?? 'exit '+result.status)
    failure.output = result.stdout
    throw failure
  }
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
    if (!sourcePath(file)) throw new Failure('unexpected source file')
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

function count(label,paths,...command) {
  let output
  try {
    output=check(label,...command)
    return countResults(paths,output)
  } catch (error) {
    for (const line of (output ?? error.output ?? '').split('\n')) {
      let row
      try { row=JSON.parse(line) } catch { continue }
      if (paths.includes(row?.file) && (!row.success || row.tests !== row.passed || !row.tests)) {
        const lines = Array.isArray(row.lines) ? row.lines.filter(Number.isSafeInteger) : []
        console.error('Check '+row.file+(lines.length ? ' at lines '+lines.join(', ') : ''))
      }
    }
    throw error instanceof Failure ? error : new Failure('incomplete test run')
  }
}

// Keep measured evidence from long rehearsals without printing paths,
// terminal data or unreviewed driver output.
function measurements(result) {
  const keys = ['abi','buttons','offsets','tapMs','single','paired','matched','elapsed','active','fast','frames','speed','draws',
    'input','late','autosaves','saveFailures','rtcSeconds','rtcActiveMs','cartridgeFrames',
    'hz','ms','pairs','holds','busy','restored','wallMs','fastMs','inputMaxMs','saveMaxMs','peakSaves','peakPictures',
    'bytes','submitted','skipped','peakPending','samples','p95Ms','maxBytes','archiveKiB']
  for (const line of result.split('\n')) {
    if (!line.startsWith('{')) continue
    const row = JSON.parse(line)
    if (!row.system && !row.settings) continue
    const facts = {}
    if (['gba','gbc','gb'].includes(row.system)) facts.system = row.system
    if (['25ms','blocked'].includes(row.mode)) facts.mode = row.mode
    if (['kitty','blocks'].includes(row.settings)) facts.settings = row.settings
    if (typeof row.rejected === 'boolean') facts.rejected = row.rejected
    if (Array.isArray(row.tapsMs) && row.tapsMs.length === 4 && row.tapsMs.every(Number.isFinite))
      facts.tapsMs = row.tapsMs
    for (const key of keys) {
      const n = row[key] ?? row.video?.[key]
      if (Number.isFinite(n)) facts[key] = n
    }
    if (Object.keys(facts).length) console.log(JSON.stringify(facts))
  }
}

function exercise(name, commands) {
  let completed = 0
  const start = performance.now()
  for (const args of commands) {
    const begin = performance.now()
    const result = check(name+' '+args.join(' '),...args)
    if (args.some(a => ['--play','--stall','tests/fixtures/settings-pty.py','tests/fixtures/import-pty.py'].includes(a)))
      measurements(result)
    if (args.includes('--play')) {
      const system = args[args.indexOf('--play')+1] ?? 'gba'
      const abi = system === 'gba' ? expectedBuild.abi : gbBuild.abi
      for (const {speed,frames,elapsed} of playWindows(result, performance.now()-begin, abi, system)) {
        console.log(system+' '+speed+'× '+frames+' frames in '+Math.round(elapsed)+' ms')
      }
    }
    ++completed
  }
  console.log(name+' · '+completed+' checks in '+Math.round(performance.now()-start)+' ms')
}

if (import.meta.main) try {
  verifySystems()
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
  stage='native inputs'
  verifyNativeInputs(source)
  verifyCandidateInputs(source)
  verifyGbInputs(source)
  stage='release inventory'
  const plan=inventory(source, expectedSystems)
  if (plan.sha256!==inventory(root, expectedSystems).sha256) throw new Failure('release inputs differ')
  console.log(plan.inputs.length+' inputs · '+plan.sha256)
  const {smoke,install,build,serial,parallel}=plan.suites
  check('source layout','node','scripts/verify-layout.mjs')
  check('npm ci offline','npm','ci','--offline','--ignore-scripts','--no-audit','--no-fund')
  check('module and native boundaries','node','scripts/verify-boundaries.mjs')
  check('original OpenTUI scenes','node','--experimental-ffi',smoke)
  check('npm run build','npm','run','build')
  check('npm run core','npm','run','core')
  for (const name of ['tames','termgba']) {
    const report=JSON.parse(check(name+' doctor --json','.native/bin/'+name,'doctor','--json'))
    if (report.version !== 1 || Object.keys(report.builds).join(',') !== expectedSystems.join(','))
      throw new Failure('wrong console list')
    for (const id of expectedSystems) {
      const required = id === 'gba' ? expectedBuild : gbBuild
      const info = report.builds[id]
      if (info.status !== 'ready' || info.abi !== required.abi || info.adapter !== required.adapter ||
          info.revision !== required.revision.slice(0,12)) throw new Failure('wrong candidate for '+id)
    }
  }
  const node=['node','--experimental-ffi','--test','--test-reporter=./scripts/suites.mjs']
  const built=count('installed and legacy build tests',[build],...node,build)
  // Scan both built ABIs before the upgrade suites stage historical players.
  check('source and native content','node','scripts/inspect-content.mjs')
  const first=count('legacy and launch tests',serial,...node,'--test-concurrency=1',...serial)
  const rest=count('remaining tests',parallel,...node,...parallel)
  const installation=count('npm run test:install',[install],'npm','run','--silent','test:install','--','--report')
  console.log((built+first+rest+installation)+' tests passed across '+(2+serial.length+parallel.length)+' files')
  check('npm run test:pcm','npm','run','test:pcm')
  exercise('Installed',plan.installed)
  stage='release input drift'
  if (inventory(source, expectedSystems).sha256!==plan.sha256) throw new Failure('release inputs changed')
  console.log(plan.hardware.length+' hardware commands excluded from automation')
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
