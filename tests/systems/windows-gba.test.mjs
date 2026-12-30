import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs'
import {join, relative} from 'node:path'
import {test} from 'node:test'
import {checksum, fingerprintId} from '../../src/contracts/records.mjs'
import {acceptsFlatSource, candidateBuild, compatibleSources, verifyCandidateBuild,
  windowsGba} from '../../src/systems/mgba/compat.mjs'
import {adapterTrialSource} from '../fixtures/windows-adapter.mjs'

const sram = '2ad072e7e8f42439d8bf0843d5de6642ed51dd37714d7ea6b8d2a77d4785df38'

test('Windows GBA accepts only the WIN05 ABI 4 identity and no flat saves', () => {
  const build = {...candidateBuild,options:'bfc241581a592acf1932fcbe9043ed5a8f8eb1d7916485473ee092058376fe1e'}
  assert.equal(fingerprintId(build),windowsGba)
  assert.equal(acceptsFlatSource({build:build.revision},build),false)
  assert.deepEqual(compatibleSources('nes',windowsGba),[])
  assert.throws(() => verifyCandidateBuild({...build,serialization:12}),/incompatible/)
  const posix = fingerprintId(candidateBuild)
  if (process.platform === 'win32') {
    assert.deepEqual(verifyCandidateBuild(build),build)
    assert.throws(() => verifyCandidateBuild(candidateBuild),/incompatible/)
    assert.deepEqual(compatibleSources('gba',windowsGba),[{fingerprint:windowsGba,loader:'gba-v11'}])
    assert.deepEqual(compatibleSources('gba',posix),[])
  } else {
    assert.equal(posix,process.platform === 'linux'
      ? '15d50c98692d23934702556f2b15793295edd10ebd17b8f601227323255e8044'
      : '208a0c17c5d339ba4063fbeea73c999f0eb4eac5a3c6289628c0ab299d538341')
    assert.throws(() => verifyCandidateBuild(build),/incompatible/)
    assert.deepEqual(compatibleSources('gba',windowsGba),[])
    assert.ok(compatibleSources('gba',posix).some(route => route.fingerprint === posix))
  }
})

// Specialize only the generated game's input sequence and marker checks.
// Both children still use WIN08's role, ticket, descriptor and reply checks.
function gbaTrial(source) {
  const trial = adapterTrialSource(source)
  const step = 'frame = player.step([])'
  const next = "const next = checksum(player.step(['a']).pixels)"
  for (const site of [step,next]) assert.equal(trial.split(site).length,2)
  return trial.replace(step,"frame = player.step(i === 12 ? ['a'] : [])").replace(next,`
    if (!player.readMemory().equals(snapshot.payloads.battery)) throw failure()
    const next = checksum(player.step(['b','right']).pixels)
    const {state,battery} = player.capture().payloads
    if (state.readUInt16LE(0x1000) !== 1 || state.readUInt16LE(0x1002) !== 13 ||
        state.readUInt16LE(0x1004) !== 0x12 || !battery.equals(snapshot.payloads.battery)) throw failure()`)
}

if (process.platform === 'win32') test('Windows GBA restricted probe and fresh SRAM restore', async () => {
  const {stageWindows,bootstrapHeader,launcherFlags} = await import('../../scripts/inputs.mjs')
  const {Stage:stage,UcrtBin:bin,SystemRoot,GbaFixture,GbaImageSha256} = process.env
  assert.match(GbaImageSha256,/^[a-f0-9]{64}$/i,'Supply the inspected standalone GbaImageSha256.')
  const rom = readFileSync(GbaFixture)
  assert.equal(checksum(rom),sram)
  const pin = stageWindows(stage,{...process.env,Core:'gba',Gba:'1'},process.execPath)
  const cwd = join(stage,'inputs'), exe = join(stage,'tames.exe')
  const env = {SystemRoot,PATH:join(SystemRoot,'System32')}
  const {cores} = JSON.parse(readFileSync(join(stage,'registration.json')))
  assert.equal(fingerprintId(cores.gba.build),windowsGba)
  const digest = checksum(readFileSync(join(stage,'images/bridge.dll')))
  assert.equal(digest,GbaImageSha256.toLowerCase(),'Rebuilt GBA bridge differs from the inspected image.')
  assert.equal(cores.gba.images['bridge.dll'],digest)

  const trial = join(stage,'src/runtime/trial.mjs')
  writeFileSync(trial,gbaTrial(readFileSync(trial,'utf8')))
  mkdirSync(join(stage,'tests/fixtures'),{recursive:true})
  copyFileSync(new URL('../fixtures/windows-adapter.mjs',import.meta.url),join(stage,'tests/fixtures/windows-adapter.mjs'))
  writeFileSync(join(stage,'terminal.mjs'),`
    import assert from 'node:assert/strict'
    import {inspectBuild} from './src/app/probe.mjs'
    import {probeImport} from './src/systems/adapter.mjs'
    import {windowsAdapter} from './tests/fixtures/windows-adapter.mjs'
    await import('./src/systems/windows.mjs')
    const system = 'gba'
    assert.deepEqual(await inspectBuild({system}),
      {status:'ready',adapter:'mgba',revision:'0756cfb071bf',abi:4,serialization:11})
    assert.deepEqual(probeImport(system),{status:'ready',system,buildId:'${windowsGba}'})
    const rom = Buffer.from('${rom.toString('base64')}','base64')
    const run = input => windowsAdapter({system,rom,input})
    const original = await run(13)
    const {snapshot} = original
    assert.deepEqual(snapshot.game,{system,digest:'${sram}'})
    const {state,battery,frame} = snapshot.payloads
    assert.deepEqual([0x1000,0x1002,0x1004].map(at => state.readUInt16LE(at)),[1,12,1])
    assert.deepEqual([battery.length,battery[0],battery[1],battery.at(-1)],[32768,1,0x3c,0x6d])
    const restored = await run(snapshot)
    assert.deepEqual(restored.snapshot.payloads.frame,frame)
    assert.deepEqual(restored.snapshot.payloads.battery,battery)
    assert.equal(restored.first,original.first)
    assert.equal(restored.next,original.next)
    for (const change of [{serialization:12},{options:'0'.repeat(64)}])
      await assert.rejects(run({...snapshot,build:{...snapshot.build,...change}}),{code:'ETRIAL'})
    process.stdout.write('GBA verified')
  `)

  // Seal the disposable QA entries in the launcher. Leave the real probe,
  // registration, native loader and module permissions unchanged.
  const files = {}
  for (const name of readdirSync(stage,{recursive:true,withFileTypes:true})) {
    if (!name.isFile()) continue
    const path = join(name.parentPath,name.name)
    const id = relative(stage,path).replaceAll('\\','/')
    if (id !== 'tames.exe' && !/^(inputs|images)\//.test(id)) files[id] = checksum(readFileSync(path))
  }
  assert.equal(files['registration.json'],pin)
  writeFileSync(join(cwd,'bootstrap.h'),bootstrapHeader(files),{flag:'wx'})
  execFileSync(join(bin,'gcc.exe'),launcherFlags,{cwd,timeout:30000,
    env:{...env,PATH:bin+';'+env.PATH,TMP:cwd,TEMP:cwd}})
  copyFileSync(join(cwd,'tames.exe'),exe)
  assert.equal(execFileSync(exe,[],{cwd,env,encoding:'utf8',timeout:35000}),'GBA verified')
})
