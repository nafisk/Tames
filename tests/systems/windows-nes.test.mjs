import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {copyFileSync,mkdirSync,readFileSync,readdirSync,writeFileSync} from 'node:fs'
import {join,relative} from 'node:path'
import {test} from 'node:test'
import {checksum} from '../../src/contracts/records.mjs'
import {nes,nesBuild,windowsFceumm,windowsNes,windowsNesInputs} from '../../src/systems/nes.mjs'
import {registry} from '../../src/systems/registry.mjs'
import {nesRom} from '../fixtures/cartridges.mjs'
import {adapterTrialSource} from '../fixtures/windows-adapter.mjs'

const root = join(import.meta.dirname,'../..')
test('Windows NES binds one private NTSC fingerprint and two NROM layouts',() => {
  assert.equal(registry.has('nes'),false)
  assert.equal(checksum(readFileSync(join(root,'scripts/windows/nes.mjs'))),windowsNesInputs)
  const build = {...nesBuild,patch:checksum('Windows NES inputs')}
  const profile = windowsNes(build)
  const pair = windowsFceumm({'libretro-host.dll':checksum('host'),'fceumm.dll':checksum('core')})
  assert.deepEqual([pair.platform,pair.arch,pair.core,pair.hostDigest,pair.coreDigest,pair.version,pair.options],
    ['win32','x64','fceumm.dll',checksum('host'),checksum('core'),'(SVN) '+build.revision,{fceumm_region:'NTSC'}])
  assert.ok(profile.save.accepts(build))
  assert.ok(!windowsNes().save.accepts(build))
  assert.ok(!profile.save.accepts({...build,patch:checksum('other')}))
  assert.ok(!profile.save.accepts(nesBuild) && !nes.save.accepts(build))
  assert.throws(() => windowsNes(nesBuild))
  for (const change of [{revision:'other'},{abi:2},{serialization:2},{options:checksum('PAL')}])
    assert.throws(() => windowsNes({...build,...change}))
  const layout = (size,rom) => profile.save.layout('none','none',0,size,rom)
  for (const [chrRam,size,wrong] of [[false,25272,33472],[true,33472,25272]]) {
    const rom = nesRom({chrRam})
    assert.equal(profile.identify(rom).digest,checksum(rom))
    assert.equal(layout(size,rom),size)
    assert.throws(() => layout(wrong,rom),/state length/)
    for (const [offset,value] of [[6,2],[6,4],[6,8],[7,8],[9,1]]) {
      const bad = Buffer.from(rom)
      bad[offset] = value
      assert.throws(() => profile.identify(bad),/mapper 0/)
    }
  }
  const mmc3 = nesRom({mmc3:true})
  assert.equal(nes.identify(mmc3).digest,checksum(mmc3))
  assert.throws(() => profile.identify(mmc3),/mapper 0/)
  assert.match(profile.explainHeader(mmc3,mmc3.length),/mapper 4.*mapper 0\.$/)
  assert.throws(() => layout(25351),/state length/)
})

// These checks run inside the disposable WIN08 trial. The next picture hash
// alone cannot show that B and Right reached the game on the expected frame.
function marker({payloads:{state,frame}},ram,count,pad) {
  assert.equal(state.length,ram ? 33472 : 25272)
  assert.equal(state.toString('hex',85,93),'52414d0000080000')
  if (count !== undefined) {
    assert.equal(state.readUInt16LE(93),count)
    assert.equal(state[95],pad)
  }
  if (ram) {
    assert.equal(state.toString('hex',6744,6752),'4348525200200000')
    const changed = count !== undefined
    assert.ok(state.subarray(6752+48,6752+56).every(byte => byte === 255))
    assert.ok(state.subarray(6752+56,6752+64).every(byte => byte === (changed ? 255 : 0)))
    assert.equal(frame.readUInt32LE(4*(256*40+40)) & 0xffffff,changed ? 0xd02020 : 0x205cdc)
  }
}

function nesTrialSource(source) {
  let trial = adapterTrialSource(source)
  const replace = (before,after) => {
    assert.equal(trial.split(before).length,2)
    trial = trial.replace(before,after)
  }
  replace('frame = player.step([])',`frame = player.step([])
      marker(player.capture(),!rom[5])
      player.step(['a'])
      player.step([])
      frame = player.step([])`)
  replace("const next = checksum(player.step(['a']).pixels)",`marker(snapshot,!rom[5],11,0)
    const next = checksum(player.step(['b','right']).pixels)
    marker(player.capture(),!rom[5],12,0x82)`)
  return "import assert from 'node:assert/strict'\n"+marker.toString()+'\n'+trial
}

async function checkNes() {
  const system = 'nes'
  const {defaultBuildId} = registry.resolve(system)
  assert.deepEqual(probeImport(system),{status:'ready',system,buildId:defaultBuildId})
  const trial = (rom,input) => windowsAdapter({system,rom,input})
  await assert.rejects(trial(nesRom({mmc3:true}),12),/mapper 0/)
  const saved = []
  for (const chrRam of [false,true]) {
    const rom = nesRom({chrRam})
    const {snapshot,first,next} = await trial(rom,12)
    const restored = await trial(rom,snapshot)
    assert.deepEqual(restored.snapshot.payloads,snapshot.payloads)
    assert.deepEqual([restored.first,restored.next],[first,next])
    assert.notEqual(first,next)
    await assert.rejects(trial(rom,{...snapshot,build:{...snapshot.build,patch:checksum('unknown')}}))
    saved.push({rom,snapshot})
  }
  for (const i of [0,1]) {
    const {rom,snapshot} = saved[i], other = saved[1-i].snapshot
    await assert.rejects(trial(rom,{...snapshot,payloads:{...snapshot.payloads,state:other.payloads.state},
      hashes:{...snapshot.hashes,state:other.hashes.state}}),/Adapter check failed/)
  }
  process.stdout.write('NES verified')
}

const controller = `
  import assert from 'node:assert/strict'
  import {registry} from './src/systems/registry.mjs'
  import {probeImport} from './src/systems/adapter.mjs'
  import {checksum} from './src/contracts/records.mjs'
  import {windowsAdapter} from './tests/fixtures/windows-adapter.mjs'
  ${nesRom.toString()}
  await (${checkNes.toString()})()
`

test('Windows NES composes the WIN03 markers into the WIN08 private driver',() => {
  const trial = nesTrialSource(readFileSync(join(root,'src/runtime/trial.mjs'),'utf8'))
  for (const input of [trial,controller])
    execFileSync(process.execPath,['--input-type=module','--check'],{input})
})

if (process.platform === 'win32') test('Windows NES restricted probe and fresh child restore',async () => {
  const {stageWindows,bootstrapHeader,launcherFlags} = await import('../../scripts/inputs.mjs')
  const {Stage:stage,UcrtBin:bin,SystemRoot,NesHostSha256,NesCoreSha256} = process.env
  const inspected = {'libretro-host.dll':NesHostSha256,'fceumm.dll':NesCoreSha256}
  for (const [name,digest] of Object.entries(inspected))
    assert.match(digest,/^[a-f0-9]{64}$/,'Expected the inspected SHA256 for '+name)
  const pin = stageWindows(stage,{...process.env,Core:'nes',Nes:'1'},process.execPath)
  const registration = readFileSync(join(stage,'registration.json'))
  assert.equal(checksum(registration),pin)
  assert.deepEqual(JSON.parse(registration).cores.nes.images,inspected)
  for (const [name,digest] of Object.entries(inspected))
    assert.equal(checksum(readFileSync(join(stage,'images',name))),digest,'Unexpected staged '+name)

  // Re-seal only this fresh QA tree. Keep the registered images, production
  // probe, role admission, read permissions and child protocol intact.
  const trial = join(stage,'src/runtime/trial.mjs'), fixture = 'tests/fixtures/windows-adapter.mjs'
  writeFileSync(trial,nesTrialSource(readFileSync(trial,'utf8')))
  mkdirSync(join(stage,'tests/fixtures'),{recursive:true})
  copyFileSync(join(root,fixture),join(stage,fixture))
  writeFileSync(join(stage,'terminal.mjs'),controller)
  const files = {}
  for (const entry of readdirSync(stage,{recursive:true,withFileTypes:true})) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath,entry.name)
    const name = relative(stage,path).replaceAll('\\','/')
    if (name !== 'tames.exe' && !/^(inputs|images)\//.test(name)) files[name] = checksum(readFileSync(path))
  }
  assert.equal(files['registration.json'],pin)
  const cwd = join(stage,'inputs'), exe = join(stage,'tames.exe')
  const env = {SystemRoot,PATH:join(SystemRoot,'System32')}
  writeFileSync(join(cwd,'bootstrap.h'),bootstrapHeader(files),{flag:'wx'})
  execFileSync(join(bin,'gcc.exe'),launcherFlags,{cwd,timeout:30000,
    env:{...env,PATH:bin+';'+env.PATH,TMP:cwd,TEMP:cwd}})
  copyFileSync(join(cwd,'tames.exe'),exe)
  assert.equal(execFileSync(exe,[],{cwd,env,encoding:'utf8',timeout:75000}),'NES verified')
})
