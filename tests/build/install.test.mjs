// Slow by design. Build only from the selected commit with the pinned
// inputs already available locally. Use a disposable HOME and no network.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import fs from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {storageFixture} from '../fixtures/storage.mjs'
import {candidateBuild, gbBuild} from '../../src/systems/mgba/compat.mjs'
import {expectedAudioBuild} from '../../src/systems/audio-compat.mjs'
import {fingerprintId, checksum} from '../../src/contracts/records.mjs'
import {inventory} from '../../scripts/release-plan.mjs'
import {expectedSystems} from '../../scripts/verify-release.mjs'

test('source install keeps both launchers usable through bad inputs and an interrupted update',t=>{
  const {root,env,snapshot}=storageFixture(t)
  const cwd=join(root,'Tames candidate')
  const file=(...parts)=>join(cwd,...parts)
  const native=(...parts)=>file('.native',...parts)
  fs.mkdirSync(cwd)
  fs.mkdirSync(join(root,'Developer'))
  const source=join(homedir(),'Developer','termgba-mgba')
  assert.ok(fs.existsSync(source),'Build the original core once before this offline check.')
  fs.symlinkSync(source,join(root,'Developer','termgba-mgba'))
  execFileSync('git',['archive','HEAD','-o',join(root,'source.tar')])
  execFileSync('tar',['xf',join(root,'source.tar'),'-C',cwd])
  const originalPlan=inventory(undefined, expectedSystems)
  const installedPlan=()=>inventory(cwd, expectedSystems)
  assert.deepEqual(installedPlan(),originalPlan)
  const driver=file('tests/fixtures/import-pty.py')
  fs.renameSync(driver,driver+'.missing')
  assert.throws(()=>installedPlan(),{code:'ENOENT'})
  fs.renameSync(driver+'.missing',driver)
  const contents=fs.readFileSync(driver)
  fs.appendFileSync(driver,'\n')
  assert.notEqual(installedPlan().sha256,originalPlan.sha256)
  fs.writeFileSync(driver,contents)
  assert.deepEqual(installedPlan(),originalPlan)
  const cache=process.env.npm_config_cache ?? join(homedir(),'.npm')
  const settings={...env,GIT_ALLOW_PROTOCOL:'file',npm_config_cache:cache,npm_config_offline:'true',npm_config_update_notifier:'false'}
  function run(command,args,options={}) {
    const result=spawnSync(command,args,{cwd,env:settings,encoding:'utf8',maxBuffer:8<<20,...options})
    assert.ifError(result.error)
    return result
  }
  function ok(result) {
    assert.equal(result.status,0,result.stderr.slice(-1600))
    return result.stdout
  }
  ok(run('npm',['ci','--ignore-scripts','--offline','--no-audit','--no-fund']))
  // Mutate just the independent recipe. Even in a source archive without
  // Git metadata the default verification command must stop on drift first.
  const recipe=file('scripts','verify-release.mjs')
  const reviewed=fs.readFileSync(recipe,'utf8')
  const alternate=['gba','gbc','gb']
  const changedRecipe=reviewed.replace(/expectedSystems = Object.freeze\(\[[^\]]*\]\)/,
    'expectedSystems = Object.freeze('+JSON.stringify(alternate)+')')
  assert.notEqual(changedRecipe,reviewed)
  fs.writeFileSync(recipe,changedRecipe)
  const mismatch=run('npm',['run','verify:release'])
  assert.notEqual(mismatch.status,0)
  assert.match(mismatch.stderr,/registered systems differ from the release recipe/)
  fs.writeFileSync(recipe,reviewed)
  const build=(...args)=>run('sh',['build-core.sh',...args])
  ok(build('--audio-probe'))
  assert.equal(fs.existsSync(native('bridge.dylib')),false)
  assert.match(ok(run(native('audio-probe'),[])),/^(available|no-output)\n$/)
  fs.chmodSync(native(),0o755)
  assert.match(ok(build()),/mgba_libretro/)
  assert.equal(fs.lstatSync(native()).mode & 0o777,0o700)
  const installed=()=>['bridge.dylib','gamepad','audio.dylib','audio-probe','tty-probe','legacy-owner'].map(name=>
    [fs.lstatSync(native(name)).ino,checksum(fs.readFileSync(native(name)))])
  function verify(previous) {
    if (previous) assert.deepEqual(installed(),previous)
    for (const entry of ['legacy','candidate','gb-bridge.dylib','core-'+fingerprintId(gbBuild)])
      assert.equal(fs.existsSync(native(entry)),false)
    const probe=script=>JSON.parse(ok(run(process.execPath,['--experimental-ffi',...script])))
    for (const id of expectedSystems)
      assert.deepEqual(probe(['src/app/probe.mjs',id]),candidateBuild)
    assert.deepEqual(probe(['src/systems/audio.mjs']),expectedAudioBuild)
    for (const name of ['tames','termgba']) {
      const path=native('bin',name)
      assert.match(ok(run(path,['--help'],{cwd:root})),/Games for your Terminal/)
      const report=JSON.parse(ok(run(path,['doctor','--json'],{cwd:root})))
      assert.equal(report.build.revision,candidateBuild.revision.slice(0,12))
      assert.equal(report.build.abi,candidateBuild.abi)
      assert.deepEqual(Object.keys(report.builds),expectedSystems)
      for (const id of expectedSystems) {
        const {adapter,revision,abi,serialization}=candidateBuild
        assert.deepEqual(report.builds[id],{
          status:'ready',adapter,revision:revision.slice(0,12),abi,serialization
        })
      }
    }
    assert.deepEqual(snapshot(),[])
  }
  verify()
  assert.match(ok(build()),/Verified cached mGBA archive/)
  const archive=native('core-'+fingerprintId(candidateBuild),'mgba_libretro.a')
  const good=fs.readFileSync(archive)
  fs.writeFileSync(archive,'stale object')
  const rebuilt=ok(build())
  assert.doesNotMatch(rebuilt,/Verified cached/)
  assert.equal(fs.readFileSync(archive,'utf8'),'stale object')
  verify()
  fs.writeFileSync(archive,good)
  const previous=installed()
  const compat=file('src','systems','mgba','compat.mjs')
  const original=fs.readFileSync(compat,'utf8')
  fs.writeFileSync(compat,original.replace('tamesPrefix -= skip;', 'tamesPrefix -= 0;'))
  const bad=build()
  assert.notEqual(bad.status,0)
  assert.match(bad.stderr,/patch fingerprint/)
  fs.writeFileSync(compat,original)
  verify(previous)

  const sound=file('native/audio/v2/sound.c')
  const pinned=fs.readFileSync(sound)
  fs.appendFileSync(sound,'\n')
  const changed=build()
  assert.notEqual(changed.status,0)
  assert.match(changed.stderr,/audio fingerprint/)
  fs.writeFileSync(sound,pinned)
  verify(previous)

  const bin=join(root,'interrupt')
  fs.mkdirSync(bin)
  fs.writeFileSync(join(bin,'cc'),`#!/bin/sh
case "$*" in
  *bridge-v4.c*) echo interrupted >&2; kill -TERM "$PPID"; exit 1 ;;
  *) exec /usr/bin/cc "$@" ;;
esac
`,{mode:0o700})
  function interrupt() {
    const result=run('sh',['build-core.sh'],{env:{...settings,PATH:bin+':'+settings.PATH}})
    assert.notEqual(result.status,0)
    assert.match(result.stderr,/interrupted/)
    verify(previous)
    assert.ok(!fs.readdirSync(native()).some(name=>name.startsWith('build.')))
    assert.ok(!fs.readdirSync(cwd).some(name=>name.startsWith('.native-next.')))
  }
  interrupt()
  fs.unlinkSync(join(bin,'cc'))
  // Interrupt after audio has moved into the next installation, before the bridge.
  fs.writeFileSync(join(bin,'mv'),`#!/bin/sh
case "$*" in
  */work/bridge.dylib*) echo interrupted >&2; kill -TERM "$PPID"; exit 1 ;;
  *) exec /bin/mv "$@" ;;
esac
`,{mode:0o700})
  interrupt()
})
