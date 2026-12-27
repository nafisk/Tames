// Slow by design. Build only from the selected commit with the pinned
// inputs already available locally. Use a disposable HOME and no network.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import fs from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {storageFixture} from '../fixtures/storage.mjs'
import {expectedBuild} from '../../src/systems/mgba/compat.mjs'
import {fingerprintId, checksum} from '../../src/contracts/records.mjs'
import {inventory} from '../../scripts/acceptance.mjs'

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
  const originalPlan=inventory()
  assert.deepEqual(inventory(cwd),originalPlan)
  const driver=file('tests/fixtures/import-pty.py')
  fs.renameSync(driver,driver+'.missing')
  assert.throws(()=>inventory(cwd),{code:'ENOENT'})
  fs.renameSync(driver+'.missing',driver)
  const contents=fs.readFileSync(driver)
  fs.appendFileSync(driver,'\n')
  assert.notEqual(inventory(cwd).sha256,originalPlan.sha256)
  fs.writeFileSync(driver,contents)
  assert.deepEqual(inventory(cwd),originalPlan)
  const cache=process.env.npm_config_cache ?? join(homedir(),'.npm')
  const settings={...env,npm_config_cache:cache,npm_config_offline:'true',npm_config_update_notifier:'false'}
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
  const build=(...args)=>run('sh',['build-core.sh',...args])
  ok(build('--audio-probe'))
  assert.equal(fs.existsSync(native('bridge.dylib')),false)
  assert.match(ok(run(native('audio-probe'),[])),/^(available|no-output)\n$/)
  assert.match(ok(build()),/mgba_libretro/)
  const bridge=()=>checksum(fs.readFileSync(native('bridge.dylib')))
  function verify(previous) {
    if (previous) assert.equal(bridge(),previous)
    for (const name of ['tames','termgba']) {
      const path=native('bin',name)
      assert.match(ok(run(path,['--help'])),/Games for your Terminal/)
      const report=JSON.parse(ok(run(path,['doctor','--json'])))
      assert.equal(report.build.revision,expectedBuild.revision.slice(0,12))
      assert.equal(report.build.abi,expectedBuild.abi)
    }
    assert.deepEqual(snapshot(),[])
  }
  verify()
  assert.match(ok(build()),/Verified cached mGBA archive/)
  const archive=native('core-'+fingerprintId(expectedBuild),'mgba_libretro.a')
  const good=fs.readFileSync(archive)
  fs.writeFileSync(archive,'stale object')
  const rebuilt=ok(build())
  assert.doesNotMatch(rebuilt,/Verified cached/)
  assert.equal(fs.readFileSync(archive,'utf8'),'stale object')
  verify()
  fs.writeFileSync(archive,good)
  const previous=bridge()
  const compat=file('src','systems','mgba','compat.mjs')
  const original=fs.readFileSync(compat,'utf8')
  fs.writeFileSync(compat,original.replace('tamesPrefix -= skip;', 'tamesPrefix -= 0;'))
  const bad=build()
  assert.notEqual(bad.status,0)
  assert.match(bad.stderr,/patch fingerprint/)
  fs.writeFileSync(compat,original)
  verify(previous)

  const bin=join(root,'interrupt')
  fs.mkdirSync(bin)
  fs.writeFileSync(join(bin,'cc'),`#!/bin/sh
case "$*" in
  *-dynamiclib*) echo interrupted >&2; kill -TERM "$PPID"; exit 1 ;;
  *) exec /usr/bin/cc "$@" ;;
esac
`,{mode:0o700})
  const interruption=run('sh',['build-core.sh'],{env:{...settings,PATH:bin+':'+settings.PATH}})
  assert.notEqual(interruption.status,0)
  assert.match(interruption.stderr,/interrupted/)
  verify(previous)
  assert.ok(!fs.readdirSync(native()).some(name=>name.startsWith('build.')))
})
