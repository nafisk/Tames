import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import {join,posix,resolve,win32} from 'node:path'
import {test} from 'node:test'
import report, {countResults,suiteInventory} from '../../scripts/suites.mjs'
import {checkProject,verifyBoundaries} from '../../scripts/verify-boundaries.mjs'
import {storageFixture} from '../fixtures/storage.mjs'

const root = resolve(import.meta.dirname,'../..')
const loader = 'src/systems/mgba/load.mjs'
const retroLoader = 'src/systems/libretro.mjs'

test('the product has exactly three core entry points and an independent sound loader', () => {
  const graph = checkProject()
  const callers = [...graph].filter(([,edges]) => edges.some(e => e.to === loader))
  assert.deepEqual(callers.map(([file]) => file).sort(),
    ['src/app/probe.mjs','src/runtime/runner-entry.mjs','src/runtime/trial.mjs',
      'tests/fixtures/compatibility-trial.mjs','tests/fixtures/slot-launch.mjs'])
  assert.deepEqual([...graph].filter(([,edges]) => edges.some(e => e.to === retroLoader))
    .map(([file]) => file).sort(), ['src/app/probe.mjs','src/runtime/runner-entry.mjs','src/runtime/trial.mjs'])
  assert.throws(() => check({'src/app/probe.mjs':"import '../systems/libretro.mjs'",[retroLoader]:''}),/loader/)
  assert.throws(() => check({[retroLoader]:"dlopen(path,symbols)"}),/Unverified native/)
  assert.throws(() => check({[retroLoader]:"host.host_open(cString(path))"}),/Unverified native/)
  const trial = 'src/runtime/trial.mjs'
  assert.deepEqual([...graph].filter(([,edges]) => edges.some(edge =>
    edge.kind === 'fork' && edge.to === trial)).map(([file]) => file),['src/app/controller.mjs'])
  for (const [file,edges] of graph) if (file.startsWith('src/runtime/'))
    assert.ok(!edges.some(edge => edge.kind === 'fork'),file)
  assert.ok(graph.get('src/runtime/checkpoints.mjs').some(edge =>
    edge.kind === 'worker' && edge.to === 'src/data/worker-entry.mjs'))
  assert.ok(graph.get('src/app/view-channel.mjs').some(edge =>
    edge.kind === 'fork' && edge.to === 'src/terminal/view/view.mjs'))
  assert.ok(graph.get('terminal.mjs').some(edge => edge.kind === 'exec'))
  const sound = 'src/systems/audio.mjs'
  assert.deepEqual([...graph].filter(([,edges]) => edges.some(e => e.to === sound))
    .map(([file]) => file).sort(), ['src/app/menu-audio.mjs','src/app/probe.mjs','src/runtime/runner-entry.mjs','tests/fixtures/slot-launch.mjs'])
  for (const [file,source] of [
    ['src/app/probe.mjs',"import '../systems/audio.mjs'"],
    ['src/app/menu-audio.mjs',"import '../systems/audio.mjs'"],
    ['src/app/app.mjs',"await import('../systems/audio.mjs')"],
    ['src/runtime/trial.mjs',"await import('../systems/audio.mjs')"],
    ['src/runtime/runner-entry.mjs',"import '../systems/audio.mjs'"]
  ]) assert.throws(() => check({[file]:source,[sound]:''}),/sound loader/)
  const starterImports = [...graph].filter(([,edges]) => edges.some(e => e.to === 'starters/registry.mjs'))
  assert.equal(starterImports.length,0)
})

const check = files => verifyBoundaries(new Map(Object.entries(files)))

test('Windows file binding separates the bootstrap installer and controller reader', () => {
  const leaf = 'src/systems/windows-files.mjs', windows = 'src/systems/windows.mjs'
  const identity = 'src/systems/identity.mjs'
  for (const style of [posix,win32]) {
    const load = 'await import('+JSON.stringify('.'+style.sep+'windows-files.mjs')+')'
    const install = 'const {installFileService} = '+load
    const read = 'const {verifiedWindowsFiles} = '+load
    const graph = (file,code) => check({[style.normalize(file)]:code,[style.normalize(leaf)]:''})
    graph(windows,install)
    graph(identity,read)
    for (const [file,code] of [[windows,read],[identity,install],['src/systems/registry.mjs',install],
      [identity,'const all = '+load],[identity,'const {installFileService:verifiedWindowsFiles} = '+load],
      [windows,"import {installFileService} from './windows-files.mjs'"]])
      assert.throws(() => graph(file,code),/Windows file binding/)
  }
  assert.throws(() => check({[windows]:'dlopen(files,{other:{}})'}),/Windows file interface/)
})

test('both separators produce the same graph and enforce layer and loader rules', () => {
  for (const {sep} of [posix,win32]) {
    const path = file => file.replaceAll('/',sep)
    const ui = 'src/ui/panel.mjs', contract = 'src/contracts/record.mjs'
    const load = file => 'import('+JSON.stringify(path(file))+')'
    const graph = check({[path(ui)]:load('../contracts/record.mjs'),[path(contract)]:''})
    assert.deepEqual(graph,new Map([[ui,[{to:contract,kind:'dynamic'}]],[contract,[]]]))
    assert.throws(() => check({[path(ui)]:load('../app/app.mjs'),[path('src/app/app.mjs')]:''}),
      /Forbidden dependency from src\/ui\/panel\.mjs .* to src\/app\/app\.mjs/)
    assert.throws(() => check({[path(ui)]:load('../systems/mgba/load.mjs'),[path(loader)]:''}),
      /Unauthorized loader caller/)
  }
  assert.throws(() => check({[loader]:'',[win32.normalize(loader)]:''}),/Duplicate module/)
})

test('both separators require exact suite membership and keep the native trace serial', t => {
  const {root:source} = storageFixture(t)
  const expected = suiteInventory()
  assert.ok(expected.serial.includes('tests/build/boundaries.test.mjs'))
  for (const file of Object.values(expected).flat()) {
    fs.mkdirSync(join(source,posix.dirname(file)),{recursive:true})
    fs.writeFileSync(join(source,file),'')
  }
  for (const style of [posix,win32]) {
    assert.deepEqual(suiteInventory(source,style),expected)
    const file = join(source,expected.smoke)
    fs.unlinkSync(file)
    assert.throws(() => suiteInventory(source,style),/Missing test/)
    const extra = join(source,'test.mjs')
    fs.writeFileSync(extra,'')
    assert.throws(() => suiteInventory(source,style),/Unexpected test/)
    fs.renameSync(extra,file)
  }
})

test('suite reports match file results and failure lines across separators', async () => {
  const file = 'tests/build/boundaries.test.mjs'
  const absolute = join(root,file)
  const windows = absolute.replaceAll('/','\\')
  const counts = {tests:1,passed:1,skipped:0,cancelled:0,failed:0,todo:0}
  const summary = file => ({type:'test:summary',data:{file,success:true,counts}})
  const output = (await Array.fromAsync(report([summary(windows),summary()]))).join('')
  assert.equal(JSON.parse(output.split('\n')[0]).file,file)
  assert.equal(countResults([win32.normalize(file)],output),1)
  assert.throws(() => countResults([file,win32.normalize(file)],output),/Incomplete/)
  const failure = {type:'test:fail',data:{file:absolute.replaceAll('\\','/'),line:7}}
  const [row] = await Array.fromAsync(report([failure,summary(windows)]))
  assert.deepEqual(JSON.parse(row).lines,[7])
})

test('only the controller can fork a trial, including aliases and self forks', () => {
  const trial = 'src/runtime/trial.mjs'
  const launch = "import {fork as start} from 'node:child_process'\nstart"
  for (const file of ['src/app/recovery.mjs','src/runtime/child.mjs','src/diagnostics/tool.mjs'])
    assert.throws(() => check({[trial]:'',[file]:launch+"(new URL('../runtime/trial.mjs',import.meta.url))"}),
      /runtime fork|trial entry/)
  assert.throws(() => check({[trial]:launch+'(fileURLToPath(import.meta.url))'}),/runtime fork/)
  assert.throws(() => check({[trial]:'','src/app/controller.mjs':
    "new Worker(new URL('../runtime/trial.mjs',import.meta.url))"}),/trial entry/)
})

test('parse imports, re-exports, indirect imports and worker targets without executing modules', () => {
  const helper = 'src/diagnostics/helper.mjs'
  for (const target of ['app','data','terminal','runtime']) {
    assert.throws(() => check({
      'src/ui/panel.mjs': "export * from '../diagnostics/helper.mjs'",
      [helper]: "const go = () => import(\n '../" + target + "/tool.mjs')",
      ['src/'+target+'/tool.mjs']: ''
    }),/Forbidden dependency from src\/ui/)
  }
  for (const [from,to] of [['data','runtime'],['runtime','app'],['runtime','ui'],
    ['systems','data'],['systems','runtime']]) {
    for (const code of [
      "import '../"+to+"/target.mjs'",
      "import {Worker as Thread} from 'node:worker_threads'\nnew Thread(new URL('../"+to+"/target.mjs',import.meta.url))",
      "import {fork} from 'node:child_process'\nfork(new URL('../"+to+"/target.mjs',import.meta.url))"
    ]) assert.throws(() => check({['src/'+from+'/from.mjs']:code,['src/'+to+'/target.mjs']:''}),/Forbidden/)
  }
  for (const code of ["import(choice)","new Worker(name)","fork(path)"])
    assert.throws(() => check({[helper]:code}),/literal/)
  assert.throws(() => check({[helper]:"export * from './b.mjs'",
    'src/diagnostics/b.mjs':"import('./helper.mjs')"}),/cycle/)
  assert.throws(() => check({'src/app/entry.mjs':"import '../../tests/fake.mjs'"}),/outside src/)
  assert.throws(() => check({'src/contracts/record.mjs':"import 'node:fs'"}),/Impure/)
  assert.doesNotThrow(() => check({[helper]:"// import('./comment.mjs')\nthrow Error('never execute')"}))
})

test('aliases, diagnostic helpers and cross-store re-exports cannot bypass the graph', () => {
  for (const launch of [
    "const {fork: launch} = await import('node:child_process')\nlaunch",
    "const {Worker: Run} = await import('node:worker_threads')\nnew Run",
    "import * as threads from 'node:worker_threads'\nconst Spawn = threads['Worker']\nnew Spawn"
  ]) assert.throws(() => check({
    'src/data/worker.mjs':launch + "(new URL('../runtime/other.mjs',import.meta.url))",
    'src/runtime/other.mjs':''
  }),/Forbidden dependency/)
  assert.throws(() => check({
    'src/diagnostics/player.mjs':"import {openDiagnosticGame} from '../runtime/runner-entry.mjs'",
    'src/runtime/runner-entry.mjs':''
  }),/Unauthorized runner/)
  assert.throws(() => check({
    'src/app/controller.mjs':"import('../runtime/runner-entry.mjs')",
    'src/runtime/runner-entry.mjs':''
  }),/Unauthorized runner/)
  assert.throws(() => check({[loader]:"dlopen(candidateBridgePath('gba'), symbols)"}),/Unverified native/)
  for (const [from,to] of [['library','storage'],['storage','library']]) {
    assert.throws(() => check({
      ['src/data/'+from+'/entry.mjs']:"export * from '../helper.mjs'",
      'src/data/helper.mjs':'import(`./'+to+'/other.mjs`)',
      ['src/data/'+to+'/other.mjs']:''
    }),/Forbidden dependency/)
  }
})

test('a fourth loader, a raw binding and new starter callers fail closed', () => {
  for (const file of ['src/runtime/audio.mjs','src/diagnostics/player.mjs','src/data/files.mjs',
    'src/app/other.mjs','scripts/build.mjs','tools/checks/measure.mjs']) {
    const prefix = file.startsWith('scripts/') ? '../src/' : file.startsWith('tools/') ? '../../src/' : '../'
    for (const line of [
      "await import('"+prefix+"systems/mgba/load.mjs')",
      "await import('"+prefix+"systems/libretro.mjs')",
      "import {dlopen as bind} from 'node:ffi'",
      "process.getBuiltinModule('node:ffi').dlopen('./bridge.dylib',{})",
      "api['dlopen'](path,symbols)", "dlopen(path,{})"
    ]) assert.throws(() => check({[file]:line,[loader]:''}),/loader|native/i)
  }
  for (const file of ['src/app/launch.mjs','src/app/new.mjs'])
    assert.throws(() => check({[file]:"import '../../starters/registry.mjs'",'starters/registry.mjs':''}),
      /Unexpected starter dependency/,file)
})

test('trace native opens for passive commands, isolated doctor probe and offline runner', t => {
  const f = storageFixture(t)
  const trace = join(f.root,'bindings.jsonl'), hook = join(f.root,'trace.mjs')
  fs.writeFileSync(hook,`
    import {syncBuiltinESMExports} from 'node:module'
    import {appendFileSync} from 'node:fs'
    import {basename} from 'node:path'
    const ffi = process.getBuiltinModule('node:ffi'), open = ffi.dlopen
    ffi.dlopen = function(file,symbols) {
      appendFileSync(${JSON.stringify(trace)},JSON.stringify({file,library:basename(file),
        script:basename(process.argv[1] ?? ''),symbols:Object.keys(symbols)})+'\\n')
      const handle = open.apply(this,arguments)
      if (!handle.functions.gba_open) return handle
      return {...handle,functions:{...handle.functions,gba_open(...args) {
        appendFileSync(${JSON.stringify(trace)},JSON.stringify({opened:file})+'\\n')
        return handle.functions.gba_open(...args)
      }}}
    }
    syncBuiltinESMExports()
  `)
  const run = (...args) => {
    fs.writeFileSync(trace,'')
    const result = spawnSync(process.execPath,['--experimental-ffi',...args],
      {cwd:root,env:{...f.env,NODE_OPTIONS:'--experimental-ffi --import='+hook},encoding:'utf8',timeout:12000})
    assert.ifError(result.error)
    assert.equal(result.status,0,result.stderr)
    return fs.readFileSync(trace,'utf8').split('\n').filter(Boolean).map(row => JSON.parse(row))
      .filter(item => item.library !== 'libSystem.B.dylib')
  }
  for (const args of [['--help'],['list','--json'],['config','show'],['config','check']])
    assert.deepEqual(run('terminal.mjs',...args),[])
  const probes = run('terminal.mjs','doctor','--json')
  assert.deepEqual(probes.map(row=>row.library).sort(),['audio.dylib','bridge.dylib'])
  const coreProbes = probes.filter(row=>row.script==='probe.mjs')
  assert.equal(coreProbes.length,1)
  assert.ok(!probes.some(row => row.opened))
  for (const report of coreProbes) {
    assert.ok(report.symbols.includes('gba_build') && !report.symbols.some(s=>s.startsWith('sound_')))
  }
  assert.ok(probes.find(row=>row.script==='audio.mjs').symbols.includes('sound_build'))
  assert.deepEqual(f.snapshot(),[])
  const opened = run('--input-type=module','-e',`
    import {openRunner} from './tests/fixtures/legacy-runner.mjs'
    import {testRom} from './src/diagnostics/test-rom.mjs'
    const runner = await openRunner({root:process.env.TAMES_HOME,rom:testRom(),scripted:true,audioSink:'offline'})
    await runner.disconnect()
  `)
  const bridge = opened.filter(o => o.library === 'bridge.dylib')
  assert.equal(bridge.length,2)
  assert.deepEqual(opened.filter(o => o.opened),[{opened:bridge[0].file}])
  assert.equal(new Set(bridge.map(o => o.file)).size,1)
  assert.ok(bridge.every(o => o.script === 'legacy-runner.mjs'))
  assert.equal(bridge.filter(o => o.symbols.includes('gba_open')).length,1)
  assert.equal(bridge.filter(o => o.symbols.includes('sound_submit')).length,1)
  const candidate = run('--input-type=module','-e',`
    import {openPlayerRunner as openRunner} from './src/app/controller.mjs'
    import {testRom} from './src/diagnostics/test-rom.mjs'
    const runner = await openRunner({root:process.env.HOME+'/staged',rom:testRom(),scripted:true,audioSink:'offline'})
    await runner.disconnect()
  `)
  const core = candidate.filter(o => o.library === 'bridge.dylib')
  // Probe and execution bind the same sealed image. Only execution opens a game.
  assert.equal(core.length,2)
  assert.equal(new Set(core.map(o => o.file)).size,1)
  assert.deepEqual(candidate.filter(o => o.opened),[{opened:core[0].file}])
  assert.ok(core.every(o => o.symbols.includes('gba_open') && o.symbols.includes('gba_seed_cartridge')))
  assert.ok(core.every(o => o.script === 'runner-entry.mjs' && !o.symbols.some(name => name.startsWith('sound_'))))
  const diagnostic = run('--input-type=module','-e',`
    import {openDiagnosticGame} from './src/runtime/runner-entry.mjs'
    import {testRom} from './src/diagnostics/test-rom.mjs'
    const game = await openDiagnosticGame(testRom())
    game.close()
  `)
  const bindings = diagnostic.filter(o => o.library === 'bridge.dylib')
  assert.equal(diagnostic.length,3)
  assert.equal(bindings.length,2)
  assert.deepEqual(diagnostic.filter(o => o.opened),[{opened:bindings[1].file}])
  assert.ok(bindings.every(o => o.symbols.includes('gba_open') && o.symbols.includes('gba_seed_cartridge')))
  for (const row of [...opened,...candidate,...diagnostic])
    if (row.library) assert.ok(['bridge.dylib','audio.dylib'].includes(row.library))
  for (const row of [...coreProbes,...bridge,...core,...bindings]) {
    assert.match(row.file,/\/tames-core-[a-f0-9]{32}\/bridge\.dylib$/)
    assert.equal(fs.existsSync(row.file),false)
  }
  const streams = candidate.filter(o => o.library === 'audio.dylib')
  assert.equal(streams.length,1)
  assert.equal(streams[0].script,'runner-entry.mjs')
  assert.ok(streams[0].symbols.includes('sound_submit'))
  assert.ok(!streams[0].symbols.some(name => name.startsWith('gba_')))
})
