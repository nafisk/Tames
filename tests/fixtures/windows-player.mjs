// WIN32A offline qualification. Use the independently recorded Win32Pin and
// Win32Launcher, the WIN03 transfer directory and a fresh protected Stage.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import {dirname,join,relative} from 'node:path'
import {bootstrapHeader,launcherFlags,launcherSource,verifyWindowsStage} from '../../scripts/inputs.mjs'
import {checksum,hash} from '../../src/contracts/records.mjs'
import {adapterTrialSource} from './windows-adapter.mjs'

const fixtures = {
  sram:['sram.gba','2ad072e7e8f42439d8bf0843d5de6642ed51dd37714d7ea6b8d2a77d4785df38'],
  rtc:['rtc.gba','3ca820276c88d9da474b934dd7b7ff27a8d348e5196df0f1fbf9775eaf685e02'],
  nes:['ram.nes','c4045c9f0cda5803e72ffeadafacaba985fbf743bbaf70d17872e69eb9ec6388']
}

// These checks run inside the restricted trial, for both uninterrupted
// execution and a fresh restore. The controller compares the two pictures.
function sramStep(player,snapshot,coldOpen) {
  const markers = ({payloads:{state}}) => [0x1000,0x1002,0x1004].map(at => state.readUInt16LE(at))
  const live = player.readMemory()
  assert.equal(player.describe().clock,false)
  assert.deepEqual([live.length,live[0],live[1],live.at(-1)],[32768,1,0x3c,0x6d])
  assert.deepEqual(live,snapshot.payloads.battery)
  assert.deepEqual(markers(snapshot),[1,12,1])
  const next = checksum(player.step(['b','right']).pixels)
  assert.deepEqual(markers(player.capture()),[1,13,0x12])
  assert.deepEqual(player.readMemory(),live)
  if (coldOpen) {
    player.close()
    const cold = coldOpen()
    try {
      cold.seedMemory(live)
      for (let i=0; i<12; i++) cold.step()
      assert.deepEqual(markers(cold.capture()),[2,11,0])
      const expected = Buffer.from(live)
      expected[0] = 2
      assert.deepEqual(cold.readMemory(),expected)
    } finally { cold.close() }
  }
  return next
}

function clockStep(player,snapshot,time) {
  function check({payloads:{clock,state}}) {
    assert.equal(clock.toString('ascii',0,4),'RTC1')
    assert.equal(clock.readBigInt64LE(4),0n)
    assert.equal(clock.readBigInt64LE(12),BigInt(time.now/1000))
    const date = new Date(time.now)
    const digits = [date.getFullYear()%100,date.getMonth()+1,date.getDate(),date.getDay(),
      date.getHours(),date.getMinutes(),date.getSeconds()]
    assert.deepEqual([...state.subarray(0x21000,0x21007)],digits.map(n => 16*Math.floor(n/10)+n%10))
  }
  check(snapshot)
  time.now += 7000
  let frame
  for (let i=0; i<12; i++) frame = player.step()
  check(player.capture())
  return checksum(frame.pixels)
}

function nesStep(player,snapshot) {
  marker(snapshot,true,11,0)
  const next = checksum(player.step(['b','right']).pixels)
  marker(player.capture(),true,12,0x82)
  return next
}

const trialFile = 'src/runtime/trial.mjs'
export function playerSources(source,knownLocal) {
  // Reuse the WIN10 tag, tile-plane and pixel assertions without importing
  // a test suite into the controller or extending the trial's read list.
  const test = fs.readFileSync(new URL('../systems/windows-nes.test.mjs',import.meta.url),'utf8')
  const marker = test.match(/^function marker\([\s\S]*?^\}/m)?.[0]
  assert.ok(marker)
  let trial = adapterTrialSource(source)
  function replace(anchor,value) {
    assert.equal(trial.split(anchor).length,2,'Unexpected trial site '+anchor)
    trial = trial.replace(anchor,() => value)
  }
  replace('const player = openTrialAdapter(ticket.identity,rom)',`
    const kind = Object.keys(fixtures).find(key => fixtures[key][1] === ticket.identity.digest)
    assert.ok(kind)
    const time = {now:new Date(2026,11,25,14,32,57).getTime()}
    const open = () => openTrialAdapter(ticket.identity,rom,kind === 'rtc' ? {civilTime:() => time.now} : undefined)
    const player = open()`)
  replace('frame = player.step([])',`frame = player.step([])
      if (kind === 'sram') frame = player.step(['a'])
      if (kind === 'nes') {
        marker(player.capture(),true)
        player.step(['a'])
        player.step([])
        frame = player.step([])
      }`)
  replace("const next = checksum(player.step(['a']).pixels)",`
    const next = kind === 'rtc' ? clockStep(player,snapshot,time) :
      kind === 'nes' ? nesStep(player,snapshot) : sramStep(player,snapshot,ticket.kind === 'source' && open)`)
  const common = `import assert from 'node:assert/strict'
    const fixtures = ${JSON.stringify(fixtures)}
  `
  return {
    [trialFile]:common+marker+'\n'+sramStep+'\n'+clockStep+'\n'+nesStep+'\n'+trial,
    'tests/fixtures/windows-adapter.mjs':fs.readFileSync(new URL('./windows-adapter.mjs',import.meta.url),'utf8'),
    'terminal.mjs':common+`
      import {readFileSync} from 'node:fs'
      import {checksum} from './src/contracts/records.mjs'
      import {registry,windowsView,windowsAudio} from './src/systems/registry.mjs'
      import {windowsAdapter} from './tests/fixtures/windows-adapter.mjs'
      assert.equal(process.env.LOCALAPPDATA,${JSON.stringify(knownLocal)})
      assert.deepEqual(registry.ids,['gba','nes'])
      assert.ok(windowsView.gamepad && windowsAudio)
      await import('./src/systems/windows.mjs')
      const group = process.argv[2]
      assert.ok(Object.hasOwn(fixtures,group))
      const [name,digest] = fixtures[group]
      const rom = readFileSync(new URL('./inputs/'+name,import.meta.url))
      assert.equal(checksum(rom),digest)
      const system = group === 'nes' ? 'nes' : 'gba'
      const run = input => windowsAdapter({system,rom,input})
      const {first,next,snapshot} = await run(12)
      const restored = await run(snapshot)
      assert.deepEqual(restored.snapshot.payloads.frame,snapshot.payloads.frame)
      assert.deepEqual([restored.first,restored.next],[first,next])
      if (system === 'nes') {
        assert.notEqual(first,next)
        assert.deepEqual(restored.snapshot.payloads.state,snapshot.payloads.state)
      } else assert.deepEqual(restored.snapshot.payloads.battery,snapshot.payloads.battery)
      console.log(JSON.stringify({group,digest,build:registry.resolve(system).defaultBuildId,first,next,
        battery:snapshot.hashes.battery,clock:snapshot.hashes.clock}))
    `
  }
}

// Check the precreated sibling before copying anything into it. The launcher
// independently checks ownership and the sealed inventory again at startup.
function checkStage(stage,env) {
  const shell = join(env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe')
  execFileSync(shell,['-NoProfile','-NonInteractive','-Command',`
    $ErrorActionPreference = 'Stop'
    $owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = [IO.Directory]::GetAccessControl($env:Stage)
    $rules = $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
    if (!$acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $owner -or
        $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $owner -or $rules[0].IsInherited -or
        $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl' -or
        $rules[0].InheritanceFlags -ne 'ContainerInherit, ObjectInherit' -or $rules[0].PropagationFlags -ne 'None') {
      throw 'Expected a protected owner-only stage.'
    }
  `],{env:{...env,Stage:stage},timeout:15000})
  assert.deepEqual(fs.readdirSync(stage),[])
}

export function withPlayerStage(makeSources,run,extraPaths = []) {
  assert.equal(process.platform,'win32')
  assert.equal(process.arch,'x64')
  assert.equal(process.version,'v26.13.0')
  const {Win32A:base,Win32Pin:pin,Win32Launcher:launcher,Stage:stage,UcrtBin:bin,SystemRoot,KnownLocal} = process.env
  hash(pin)
  hash(launcher)
  assert.ok(!bin.includes(';'))
  const env = {SystemRoot,PATH:join(SystemRoot,'System32')}
  for (const name of ['USERPROFILE','HOME','TEMP','TMP']) env[name] = process.env[name]
  for (const path of [stage,base,bin,...extraPaths,KnownLocal,env.USERPROFILE,env.HOME,env.TEMP,env.TMP]) {
    assert.match(path,/^[A-Z]:\\/i)
    assert.ok(fs.lstatSync(path).isDirectory())
    assert.equal(fs.realpathSync.native(path),path)
  }
  assert.equal(KnownLocal,join(env.USERPROFILE,'AppData','Local'))
  const library = join(KnownLocal,'Tames')
  assert.equal(fs.lstatSync(library,{throwIfNoEntry:false}),undefined)
  assert.equal(dirname(stage),dirname(base))
  assert.notEqual(stage.toLowerCase(),base.toLowerCase())
  checkStage(stage,env)
  verifyWindowsStage(base,pin,launcher)
  try {
    for (const name of fs.readdirSync(base))
      fs.cpSync(join(base,name),join(stage,name),{recursive:true,errorOnExist:true,force:false})
    verifyWindowsStage(stage,pin,launcher)
    const read = name => fs.readFileSync(join(stage,name))
    const cwd = join(stage,'inputs'), exe = join(stage,'tames.exe')
    const {common:{tools}} = JSON.parse(read('registration.json'))
    assert.equal(checksum(fs.readFileSync(process.execPath)),tools.node.sha256)
    for (const tool of ['gcc','ld','ar'])
      assert.equal(checksum(fs.readFileSync(join(bin,tool+'.exe'))),tools[tool].sha256)
    assert.deepEqual(read('inputs/launcher.c'),launcherSource())
    assert.match(read('src/systems/windows.mjs').toString(),/^const combinedPlayer = true$/m)
    const sources = makeSources(name => read(name).toString(),KnownLocal)
    for (const [name,code] of Object.entries(sources)) {
      if (name.startsWith('tests/')) fs.mkdirSync(join(stage,'tests/fixtures'),{recursive:true})
      fs.writeFileSync(join(stage,name),code,{flag:name.startsWith('tests/') ? 'wx' : 'w'})
    }
    const files = {}
    for (const file of fs.readdirSync(stage,{recursive:true,withFileTypes:true})) {
      if (!file.isFile()) continue
      const name = relative(stage,join(file.parentPath,file.name)).replaceAll('\\','/')
      if (name !== 'tames.exe' && !/^(inputs|images)\//.test(name)) files[name] = checksum(read(name))
    }
    assert.equal(files['registration.json'],pin)
    for (const [name,code] of Object.entries(sources)) assert.equal(files[name],checksum(code))
    fs.writeFileSync(join(cwd,'bootstrap.h'),bootstrapHeader(files),{flag:'wx'})
    execFileSync(join(bin,'gcc.exe'),launcherFlags,{cwd,timeout:30000,
      env:{...env,PATH:bin+';'+env.PATH,TEMP:cwd,TMP:cwd}})
    fs.copyFileSync(join(cwd,'tames.exe'),exe)
    console.log(JSON.stringify({pin,launcher,qaLauncher:checksum(read('tames.exe')),bootstrap:checksum(read('inputs/bootstrap.h'))}))
    run({stage,cwd,exe,env})
  } finally {
    verifyWindowsStage(base,pin,launcher)
    assert.equal(fs.lstatSync(library,{throwIfNoEntry:false}),undefined)
  }
}

function qualify(groups) {
  assert.ok(groups.length && groups.every(group => Object.hasOwn(fixtures,group)) && new Set(groups).size === groups.length)
  const {Win03} = process.env
  withPlayerStage((read,local) => playerSources(read(trialFile),local),({cwd,exe,env}) => {
    for (const group of groups) {
      const [name,digest] = fixtures[group]
      const path = join(Win03,name), stat = fs.lstatSync(path)
      assert.ok(stat.isFile() && stat.nlink === 1 && stat.size === (group === 'nes' ? 16400 : 32768))
      const rom = fs.readFileSync(path)
      assert.equal(checksum(rom),digest)
      fs.writeFileSync(join(cwd,name),rom,{flag:'wx'})
      const result = JSON.parse(execFileSync(exe,[group],{cwd,env,timeout:30000,encoding:'utf8'}))
      assert.equal(result.group,group)
      assert.equal(result.digest,digest)
      console.log(JSON.stringify(result))
    }
  },[Win03])
}

if (import.meta.main) qualify(process.argv.slice(2))
