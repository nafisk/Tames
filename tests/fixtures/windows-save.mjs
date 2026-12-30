// Run only against an independently checked WIN30D stage. The copied tree
// gets a new bootstrap inventory before any of its entry points can run.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {execFile,execFileSync,spawnSync} from 'node:child_process'
import {promisify} from 'node:util'
import {setTimeout as delay} from 'node:timers/promises'
import {dirname,isAbsolute,join,relative} from 'node:path'
import {bootstrapHeader,launcherFlags,launcherSource,verifyWindowsStage} from '../../scripts/inputs.mjs'
import {checksum} from '../../src/contracts/records.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {memoryPaint} from './presentation.mjs'
import {snapshot} from './storage.mjs'
import {measureStall,observeStalls,stallSource} from './windows-stall.mjs'

const pin = '786ead99a1e2da1028c6b220695eff02575707e7e512fd5716bd76939d73df0a'
const launcher = 'c6c750c05450dc599cd00f1b4a4ff3ee3e600c32fb25256baabcba3065281d68'
const cuts = ['before-fallback','after-fallback','before-primary','after-primary']
const groups = [...cuts,'receipt','readers','import','protect','play','load','shell']
const rom = testRom()
const digest = checksum(rom)
const other = Buffer.from(rom)
other[other.length-1] ^= 1

function insert(source,anchor,replacement) {
  assert.equal(source.split(anchor).length,2,'Unexpected WIN30D site '+anchor)
  return source.replace(anchor,() => replacement)
}

// WIN17's publication hook, armed by the real detach proof. In a worker,
// process.exit alone would leave the runner alive. Hold the native boundary
// until the controller exits and the actual launcher drains its job.
function workerFault(port,group,folder,fs,join,checksum) {
  if (fs.existsSync(join(folder,'marker'))) return
  const post = port.postMessage.bind(port)
  let proof
  const mark = data => {
    const temp = join(folder,'marking')
    fs.writeFileSync(temp,JSON.stringify({group,proof,...data}),{flag:'wx'})
    fs.renameSync(temp,join(folder,'marker'))
  }
  port.postMessage = (message,...args) => {
    if (message.op === 'publishing' && message.proof.kind === 'detach') proof = message.proof
    if (group === 'receipt' && proof && message.result?.outcome === 'committed') {
      mark({lost:message.result})
      // Deliver the proof but drop the receipt. Release via the worker's
      // normal queue so the replacement must reacquire and reconcile.
      port.emit('message',{op:'release',request:{abandon:true}})
      return
    }
    return post(message,...args)
  }
  globalThis.qaPublish = (side,target,expected,bytes) => {
    if (!proof || !expected || group === 'receipt') return
    const name = target.split('\\').at(-1)
    const index = name === 'game.json' ? 'primary' : name === 'game.previous.json' ? 'fallback' : null
    if (!index || group !== side+'-'+index) return
    mark({side,index,old:checksum(expected.bytes),next:checksum(bytes)})
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20000)
    process.exit(91)
  }
}

// WIN08's native file access check, after the real restricted GBA probe.
// Never write through a handle, even if the restriction is broken.
async function checkRestrictedWrite() {
  const {dlopen} = await import('node:ffi')
  const {join} = await import('node:path')
  const {functions:k} = dlopen('kernel32.dll',{
    CreateFileW:{arguments:['buffer','uint32','uint32','pointer','uint32','uint32','pointer'],return:'pointer'},
    CloseHandle:{arguments:['pointer'],return:'uint32'}
  })
  const path = Buffer.from(join(process.cwd(),'inputs','medium.txt')+'\0','utf16le')
  function access(mask) {
    const handle = k.CreateFileW(path,mask,7,0n,3,0,0n)
    if (handle === 0xffffffffffffffffn) return false
    if (!k.CloseHandle(handle)) throw Error('Canary close failed.')
    return true
  }
  if (!access(0x80000000) || access(0x40000000)) throw Error('Expected read without write access.')
}

export function qualificationSources(group,read,knownLocal) {
  assert.ok(groups.includes(group))
  const sources = {}
  if (group === 'readers') {
    // Hold only the Home shortcut replacement, while the catalog guard and
    // pending decision are still live. The outside driver retries list.
    const file = 'src/data/files.mjs'
    const publish = 'stage.publish(destination)'
    sources[file] = insert(read(file),publish,`
    if (expected && target === join(${JSON.stringify(knownLocal)},'Tames','library.json') &&
        JSON.parse(expected.bytes).record.target && !JSON.parse(stage.read(Buffer.alloc(Number(stage.info.size)))).record.target) {
      const folder = join(import.meta.dirname,'../../inputs')
      fs.writeFileSync(join(folder,'listing'),'pending',{flag:'wx'})
      const wait = new Int32Array(new SharedArrayBuffer(4))
      const until = performance.now()+6500
      while (!fs.existsSync(join(folder,'listed'))) {
        if (performance.now() >= until) throw Error('Missing concurrent list')
        Atomics.wait(wait,0,0,10)
      }
    }
    ${publish}`)
  }
  if (cuts.includes(group) || group === 'import') {
    const file = 'src/data/files.mjs'
    const publish = 'stage.publish(destination)'
    // publishWindows has a verifier, not the bytes. Read the already
    // checked staging handle before its name can change.
    sources[file] = insert(read(file),publish,`
    const qaBytes = expected && globalThis.qaPublish && stage.read(Buffer.alloc(Number(stage.info.size)))
    globalThis.qaPublish?.('before',target,expected,qaBytes)
    ${publish}
    globalThis.qaPublish?.('after',target,expected,qaBytes)`)
  }
  if (cuts.includes(group) || group === 'receipt') {
    const file = 'src/data/player-worker.mjs'
    const start = 'await runStorageWorkerV2(parentPort,'
    sources[file] = insert(read(file),start,`
    import fs from 'node:fs'
    import {join} from 'node:path'
    import {checksum} from '../contracts/records.mjs'
    ;(${workerFault})(parentPort,${JSON.stringify(group)},join(import.meta.dirname,'../../inputs'),fs,join,checksum)
    ${start}`)
  }
  if (group === 'protect') {
    // Keep the real probe's exit code and restrictions. Record only which
    // native admission check rejected the substituted or absent bridge.
    const file = 'src/app/probe.mjs'
    const failure = "process.exitCode = process.argv0 === 'tames-core-probe' ? 3 : error.code === 'ENOENT' ? 2 : 1"
    const success = 'process.stdout.write(JSON.stringify(probeCandidateBuild(system).build))'
    const probe = insert(read(file),success,`
    const checked = probeCandidateBuild(system).build
    await (${checkRestrictedWrite})()
    process.stdout.write(JSON.stringify(checked))`)
    sources[file] = insert(probe,failure,`
    if (error.message === 'Windows native check failed at registered digest.') process.stdout.write('digest')
    if (error.message === 'Windows native check failed at file identity.') process.stdout.write('identity')
    ${failure}`)
  }
  if (group === 'play' || group === 'load') {
    const play = group === 'play'
    const file = play ? 'src/runtime/runner-entry.mjs' : 'src/runtime/trial.mjs'
    sources[file] = stallSource(read(file),play ? 'runner' : 'trial',digest)
    const controller = 'src/app/controller.mjs'
    sources[controller] = observeStalls(read(controller))
  }
  sources['terminal.mjs'] = `
    import assert from 'node:assert/strict'
    import fs, {readFileSync,readdirSync,readlinkSync} from 'node:fs'
    import {join} from 'node:path'
    import {setTimeout as delay} from 'node:timers/promises'
    import {playerServices,windowsController} from './src/app/app.mjs'
    import {openVerified} from './src/app/controller.mjs'
    import {inspectBuild} from './src/app/probe.mjs'
    import {previewImports} from './src/app/reconcile.mjs'
    import {copyWindowsSave} from './src/app/recovery.mjs'
    import {checksum} from './src/contracts/records.mjs'
    import {readWindowsRecord} from './src/data/files.mjs'
    import {peekCatalogV2} from './src/data/library/catalog.mjs'
    import {inspectSelection} from './src/data/library/selection.mjs'
    import {lockGame,sessionBusy} from './src/data/lock.mjs'
    import {home} from './src/data/root.mjs'
    import {inspectIndexesV2} from './src/data/storage/index.mjs'
    import {positionReader} from './src/data/storage/read.mjs'
    import {openCurrentWriter} from './src/data/upgrade/replay.mjs'
    import {probeImport,windowsProbe} from './src/systems/adapter.mjs'
    import {spawnSync} from 'node:child_process'
    import {openWindowsFile} from './src/systems/identity.mjs'
    import {registry,windowsAudio,windowsView} from './src/systems/registry.mjs'
    ${memoryPaint}
    ${snapshot}
    ${measureStall}
    ${qualify}
    await qualify(${JSON.stringify(group)},${JSON.stringify(knownLocal)},'${digest}','${checksum(other)}')
  `
  return sources
}

// Serialized into the disposable controller with the same native roles,
// real-time runner, memory picture receipt and silent settings as WIN30.
async function qualify(group,knownLocal,digest,otherDigest) {
  await windowsController()
  assert.deepEqual(registry.ids,['gba'])
  assert.equal(windowsAudio,null)
  assert.equal(windowsView.gamepad,undefined)
  const {pages,openRunner} = await playerServices()
  const folder = join(import.meta.dirname,'inputs')
  const root = knownLocal ? home : join(folder,'store')
  if (knownLocal) assert.equal(home,join(knownLocal,'Tames'))
  const game = {system:'gba',digest}
  const path = join(folder,'Generated.gba'), second = join(folder,'Second.gba')
  const dir = join(root,'games','gba',digest)
  const primary = join(dir,'game.json'), fallback = join(dir,'game.previous.json')
  const library = join(root,'library.json')
  const pair = () => inspectIndexesV2(dir,game)
  const catalog = () => peekCatalogV2(root)
  const busy = () => sessionBusy(game,root)
  const {defaultBuild,defaultBuildId} = registry.resolve('gba')
  const positions = positionReader(defaultBuild)
  const mode = process.argv[2]
  const marker = join(folder,'marker')
  const read = file => JSON.parse(readFileSync(file))
  const save = (file,data) => fs.writeFileSync(file,JSON.stringify(data),{flag:'wx'})
  const hash = file => checksum(readFileSync(file))
  const evidence = join(folder,'before')
  const report = data => console.log(JSON.stringify({group,...data}))
  const exact = (status,pixels) => ({frame:status.frameNumber,pixels:checksum(pixels)})
  function position(index = pair().current,target) {
    const {manifest,payloads} = positions.read(dir,index,target)
    return exact(manifest,payloads.frame)
  }
  function checkPosition(frame) {
    const value = position()
    assert.equal(value.frame,frame)
    return value
  }
  async function open(file = path,expected) {
    const paints = []
    const view = {paneRevision:1,request(type,data) {
      assert.equal(type,'frame')
      paints.push(data)
      return memoryPaint(data)
    }}
    const result = await openVerified({kind:'open',path:file},{root,resolve:pages.resolve,openRunner,view,
      pane:{epoch:1,state:{columns:80,rows:24}}})
    assert.equal(result.screen,'game',result.message)
    const {first,runner} = result
    assert.equal(first.status.paused,false)
    assert.equal(first.audio.running,false)
    assert.equal(first.activity.status,'target')
    assert.equal(runner.ready.game.digest,file === path ? digest : otherDigest)
    assert.equal(runner.ready.resumed,!!expected)
    if (expected) assert.deepEqual(exact(first.status,paints[0].frame.pixels),expected)
    return result
  }
  async function pause(runner,start) {
    if (start !== undefined) {
      assert.equal((await runner.request('key',{action:'a',down:true})).result,'posted')
      const until = performance.now()+2500
      while ((await runner.request('status')).status.frameNumber < start+5) {
        assert.ok(performance.now() < until,'No real-time progress')
        await delay(20)
      }
      assert.equal((await runner.request('key',{action:'menu',down:true})).result,'menu')
    }
    const picture = await runner.request('picture',{geometry:1})
    assert.ok(picture.status.paused)
    assert.equal(picture.audio.running,false)
    return exact(picture.status,picture.result.pixels)
  }
  async function slot(runner,action) {
    const {stamp,revision} = (await runner.request('slots',{action:'read'})).result
    return runner.request('slots',{action,stamp,revision,confirmed:action,number:1,name:'Saved'})
  }
  async function finish(runner,destination = 'detach') {
    assert.equal((await runner.close({destination})).code,0)
    assert.equal(runner.receipt.outcome,'committed')
    assert.equal(sessionBusy(runner.ready.game,root),false)
    return runner.receipt
  }
  async function other() {
    const {runner,first} = await open(second)
    await pause(runner,first.status.frameNumber)
    await finish(runner,'home')
  }
  function passive(file) {
    const prior = readWindowsRecord(file,1048576)
    const reader = openWindowsFile(file,'read')
    assert.equal(reader.info.ino,prior.info.ino)
    return () => {
      try {
        assert.deepEqual(reader.read(Buffer.alloc(prior.bytes.length)),prior.bytes)
        assert.throws(() => reader.check(),{code:'ESTALE'})
        const next = readWindowsRecord(file,1048576)
        assert.notEqual(next.info.ino,reader.info.ino)
        assert.notDeepEqual(next.bytes,prior.bytes)
      } finally { reader.close() }
    }
  }

  if (mode === 'start' || mode === '--menu') assert.equal(fs.existsSync(root),false)
  if (group === 'play' || group === 'load') {
    const result = await measureStall({group,open,pause,slot,busy,checkPosition,other,assert,delay})
    return report(result)
  }
  if (group === 'import') {
    const pending = join(root,'catalog.pending.json')
    const journal = join(dir,'import.json')
    if (mode === 'start') {
      const token = await inspectSelection(path,{system:'gba'})
      const preview = await previewImports(root,[{token,label:token.name}])
      globalThis.qaPublish = (side,target) => {
        if (side === 'before' && target === library && fs.existsSync(pending)) {
          assert.equal(read(journal).record.phase,'ready')
          save(marker,{group,pending:hash(pending),journal:hash(journal)})
          process.exit(73)
        }
      }
      await preview.confirm()
      assert.fail('Expected decided import interruption')
    }
    assert.deepEqual(read(marker),{group,pending:hash(pending),journal:hash(journal)})
    let probes = 0
    const lease = await openCurrentWriter(root,{inspectImport(system) {
      const result = probeImport(system)
      assert.deepEqual(result,{status:'ready',system:'gba',buildId:defaultBuildId})
      probes++
      return result
    }})
    try { lease.recoverPendingImport() } finally { lease.close() }
    assert.ok(probes)
    assert.equal(catalog().entries.length,1)
    assert.equal(hash(catalog().entries[0].path),digest)
    assert.equal(hash(path),digest)
    for (const file of [journal,pending]) assert.equal(fs.existsSync(file),false)
    return report({marker:'decided',probes,revision:catalog().revision})
  }
  if (group === 'protect' && mode !== 'start') {
    const before = snapshot(root)
    const {args,options} = windowsProbe(registry.resolve('gba'))
    const result = spawnSync(process.execPath,args,{...options,stdio:['ignore','pipe','ignore'],
      timeout:10000,encoding:'utf8'})
    assert.ifError(result.error)
    assert.equal(result.status,3)
    assert.equal(result.stdout,mode === 'missing' ? 'identity' : 'digest')
    if (mode === 'missing') {
      assert.equal(fs.existsSync(path),false)
      assert.equal(fs.existsSync(join(import.meta.dirname,'images','bridge.dll')),false)
      const destination = join(folder,'backup')
      const copy = await copyWindowsSave({path,destination,root,systems:registry})
      assert.equal(copy.verified,false)
      assert.match(copy.explanation,/unverified/)
      assert.equal(read(join(destination,'backup.json')).kind,'unverified')
      assert.deepEqual(snapshot(join(destination,'game')),snapshot(dir).filter(([name]) => name !== 'session.lock'))
      await assert.rejects(copyWindowsSave({path,destination,root,systems:registry}))
    }
    assert.deepEqual(snapshot(root),before)
    return report({marker:mode,rejected:result.stdout})
  }
  if (mode === 'reopen') {
    const base = read(evidence)
    const {current,previous} = pair()
    assert.equal(busy(),false)
    let expected = base.frozen
    if (group === 'shell') {
      expected = base.prior
      assert.deepEqual(position(current,1),base.frozen)
    } else if (group.includes('-')) {
      const cut = read(marker)
      assert.equal(cut.side+'-'+cut.index,group)
      assert.equal(cut.proof.kind,'detach')
      assert.equal(cut.proof.revision,base.revision+1)
      assert.equal(cut.proof.previous,base.primary)
      const promoted = group === 'after-primary'
      const rotated = group !== 'before-fallback'
      assert.equal(cut.old,cut.index === 'primary' ? base.primary : base.fallback)
      assert.equal(cut.next,cut.index === 'primary' ? cut.proof.current : base.primary)
      assert.equal(hash(primary),promoted ? cut.proof.current : base.primary)
      assert.equal(hash(fallback),rotated ? base.primary : base.fallback)
      assert.equal(current.revision,base.revision+Number(promoted))
      assert.equal(previous.revision,base.revision-Number(!rotated))
      if (!promoted) expected = base.prior
      assert.deepEqual(position(rotated ? previous : current),base.prior)
      assert.deepEqual(position(current,1),base.frozen)
    }
    assert.deepEqual(position(current),expected)
    const {runner} = await open(path,expected)
    await pause(runner,expected.frame)
    await finish(runner,'home')
    return report({marker:group,revision:current.revision,previous:previous?.revision,restored:expected.frame})
  }

  const {runner,first} = await open()
  const frozen = await pause(runner,first.status.frameNumber)
  assert.ok(busy())
  if (group === 'protect') {
    assert.equal((await inspectBuild({system:'gba'})).status,'ready')
    assert.equal(process.env.PATH.toLowerCase(),join(process.env.SystemRoot,'System32').toLowerCase())
    assert.equal(process.cwd(),import.meta.dirname)
    await finish(runner)
    assert.deepEqual(position(),frozen)
    const before = snapshot(root)
    const link = join(folder,'redirect')
    fs.symlinkSync(root,link,'junction')
    try { await assert.rejects(openCurrentWriter(link)) }
    finally { fs.unlinkSync(link) }
    for (const bad of ['\\\\invalid\\share\\game.gba',path+':stream']) {
      await assert.rejects(inspectSelection(bad,{system:'gba'}),{code:'EINVAL'})
      await assert.rejects(copyWindowsSave({path,destination:bad,root,systems:registry}))
    }
    assert.equal(hash(path),digest)
    assert.deepEqual(snapshot(root),before)
    return report({marker:'probe ready, junction and unsafe paths rejected'})
  }
  if (group === 'readers') {
    const started = performance.now()
    assert.throws(() => lockGame(game,root,undefined,true),{code:'EBUSY'})
    const busyMs = performance.now()-started
    assert.ok(busyMs < 1000)
    const oldLibrary = passive(library), oldGame = passive(primary)
    const revision = catalog().revision
    assert.equal((await slot(runner,'save')).result.status,'committed')
    oldGame()
    assert.deepEqual(position(pair().current,1),frozen)
    const saving = passive(primary)
    assert.equal((await finish(runner,'home')).shortcut.status,'cleared')
    saving()
    oldLibrary()
    assert.equal(catalog().target,null)
    const homeRevision = catalog().revision
    assert.ok(homeRevision > revision)
    const throughDetach = passive(library)
    const next = await open(path,frozen)
    const held = await pause(next.runner,frozen.frame)
    const index = passive(primary)
    const before = pair().current
    const receipt = await finish(next.runner)
    assert.equal(receipt.shortcut.status,'kept')
    index()
    throughDetach()
    assert.equal(receipt.revision,before.revision+1)
    assert.deepEqual(pair().previous,before)
    assert.deepEqual(position(),held)
    assert.ok(catalog().revision > homeRevision)
    assert.equal(catalog().target.key,'gba/'+digest)
    return report({busyMs,game:receipt.revision,library:[revision,homeRevision,catalog().revision]})
  }
  assert.equal((await slot(runner,'save')).result.status,'committed')
  const before = pair()
  assert.ok(before.previous)
  const base = {prior:position(),frozen,primary:hash(primary),fallback:hash(fallback),revision:before.current.revision}
  assert.ok(base.prior.frame < frozen.frame)
  save(evidence,base)
  if (group === 'shell') {
    assert.ok(process.stdin.isTTY && process.stdout.isTTY)
    process.stdin.setRawMode(true)
    await new Promise(resolve => process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[HWIN33',resolve))
    save(marker,{group,frame:frozen.frame})
    fs.writeFileSync(join(folder,'pending'),process.pid+' '+runner.pid,{flag:'wx'})
    fs.renameSync(join(folder,'pending'),join(folder,'ready'))
    await runner.closed
    assert.fail('Expected controller interruption')
  }
  if (group === 'receipt') {
    const blocker = openWindowsFile(fallback,'sync')
    try {
      await assert.rejects(runner.close(),{action:'close',code:'EBUSY'})
      assert.equal(runner.receipt,undefined)
      assert.ok(busy())
      assert.deepEqual(pair(),before)
      assert.deepEqual(await pause(runner),frozen)
      assert.equal((await runner.request('status')).saves.recovery.reason,'save-failed')
    } finally { blocker.close() }
    const retry = () => runner.request('recover',{action:'retry'})
    await assert.rejects(retry(),{code:'EWORKER'})
    const {lost,proof} = read(marker)
    assert.equal(lost.outcome,'committed')
    assert.equal(lost.revision,base.revision+1)
    assert.equal(proof.kind,'detach')
    assert.equal(proof.sequence,lost.sequence)
    assert.equal(proof.revision,lost.revision)
    assert.equal(hash(primary),proof.current)
    assert.equal(hash(fallback),base.primary)
    const committed = pair()
    assert.deepEqual(committed.previous,before.current)
    assert.deepEqual(position(),frozen)
    assert.equal((await runner.request('status')).saves.recovery.reason,'uncertain')
    assert.equal(runner.receipt,undefined)
    const {result} = await retry()
    assert.equal(result.shortcut.status,'unconfirmed')
    const {session,branch,sequence,revision} = lost
    assert.deepEqual(result,{outcome:'committed',session,branch,sequence,revision,shortcut:{status:'unconfirmed'}})
    assert.ok(busy())
    await assert.rejects(retry(),{action:'recover',code:'ERUNNER'})
    assert.deepEqual(await finish(runner),result)
    assert.deepEqual(pair(),committed)
    assert.equal(hash(primary),proof.current)
    assert.equal(hash(fallback),proof.previous)
    return report({marker:'lost committed detach',revision:result.revision,sequence:result.sequence})
  }
  const closing = runner.close().then(() => assert.fail('Missed interruption'),error => { throw error })
  const until = performance.now()+7000
  while (!fs.existsSync(marker)) {
    assert.ok(performance.now() < until,'Missing publication marker')
    await Promise.race([closing,delay(10)])
  }
  assert.equal(read(marker).group,group)
  assert.ok(busy())
  assert.equal(runner.receipt,undefined)
  process.exit(73)
}

// Reuse WIN07's private-console harness. The real runner is hidden, so
// require the controller in this console and allow its runner to be absent
// from the console list. Wait on both process handles. Never send Ctrl+C.
export function consoleSource() {
  const test = fs.readFileSync(new URL('../app/process.test.mjs',import.meta.url),'utf8')
  const source = /const consoleFixture = String.raw`([^\x60]+)`/.exec(test)?.[1]
  assert.ok(source)
  const start = source.indexOf('  if (GetConsoleProcessList(members,4) != 4)')
  const end = source.indexOf('  result = 17;')
  assert.ok(start > 0 && end > start)
  const body = source.slice(0,start)+`
  DWORD count = GetConsoleProcessList(members,4);
  BOOL found = FALSE;
  if (count < 3 || count > 4) goto done;
  for (DWORD i = 0; i < count; i++) {
    if (members[i] == controller) found = TRUE;
    else if (members[i] != GetCurrentProcessId() && members[i] != p.dwProcessId &&
             members[i] != helper) goto done;
  }
  if (!found || strcmp(argv[1],"kill")) goto done;
  HANDLE owner = OpenProcess(SYNCHRONIZE|PROCESS_TERMINATE,FALSE,controller);
  HANDLE child = OpenProcess(SYNCHRONIZE,FALSE,helper);
  result = 15;
  CONSOLE_CURSOR_INFO hidden = {0};
  CONSOLE_SCREEN_BUFFER_INFO buffer;
  DWORD raw = 0, read = 0;
  WCHAR active[5] = {0};
  HANDLE screen = CreateFileW(L"CONOUT$",GENERIC_READ|GENERIC_WRITE,3,NULL,OPEN_EXISTING,0,NULL);
  // VT Home addresses the visible window, which can start below buffer row zero.
  BOOL inputOK = GetConsoleMode(in,&raw);
  BOOL outputOK = GetConsoleScreenBufferInfo(screen,&buffer);
  if (outputOK) {
    COORD home = {buffer.srWindow.Left,buffer.srWindow.Top};
    outputOK = ReadConsoleOutputCharacterW(screen,active,5,home,&read);
  }
  // Establish a measurable Win32 cursor change independently of the VT
  // request. The console can still report a visible cursor after DECTCEM.
  CONSOLE_CURSOR_INFO interrupted = {cursor.dwSize,FALSE};
  BOOL cursorOK = SetConsoleCursorInfo(screen,&interrupted) && GetConsoleCursorInfo(screen,&hidden);
  BOOL running = child && WaitForSingleObject(child,0) == WAIT_TIMEOUT;
  if (!owner || !running || !inputOK || (raw & ENABLE_ECHO_INPUT) ||
      !outputOK || read != 5 || memcmp(active,L"WIN33",sizeof active) ||
      !cursorOK || hidden.bVisible) {
    FILE *failure = fopen("console-check","w");
    if (failure) {
      fprintf(failure,"owner=%d child=%d running=%d input=%d mode=%lu output=%d read=%lu marker=%d cursor=%d visible=%d",
        !!owner,!!child,running,inputOK,raw,outputOK,read,!memcmp(active,L"WIN33",sizeof active),cursorOK,hidden.bVisible);
      fclose(failure);
    }
    goto done;
  }
  result = 16;
  if (!CloseHandle(screen) || !TerminateProcess(owner,1)) goto done;
`+source.slice(end)
  return insert(body.replace('(kill ? 1u : 23u)','1u'),'  STARTUPINFOW si = {0};',`
  DWORD written;
  COORD origin = {0,0};
  if (!(beforeIn & ENABLE_ECHO_INPUT) || !cursor.bVisible ||
      !SetConsoleMode(out,beforeOut | ENABLE_PROCESSED_OUTPUT | ENABLE_VIRTUAL_TERMINAL_PROCESSING) ||
      !GetConsoleMode(out,&beforeOut) ||
      !WriteConsoleOutputCharacterW(out,L"HOME",4,origin,&written) || written != 4 ||
      !SetConsoleCursorPosition(out,(COORD){0,2})) return 20;
  STARTUPINFOW si = {0};`).replace('  result = 0;',`
  WCHAR text[4];
  screen = CreateFileW(L"CONOUT$",GENERIC_READ|GENERIC_WRITE,3,NULL,OPEN_EXISTING,0,NULL);
  if (!ReadConsoleOutputCharacterW(screen,text,4,origin,&written) || written != 4 ||
      memcmp(text,L"HOME",sizeof text) || !CloseHandle(screen)) return 21;
  result = 0;`)
}

async function run(group) {
  assert.equal(process.platform,'win32')
  assert.equal(process.arch,'x64')
  assert.equal(process.version,'v26.13.0')
  assert.ok(groups.includes(group),'Choose one WIN33 group')
  const {Win30D:base,Stage:stage,UcrtBin:bin,SystemRoot,KnownLocal} = process.env
  for (const path of [stage,base,bin,SystemRoot]) assert.ok(isAbsolute(path))
  const env = {SystemRoot,PATH:join(SystemRoot,'System32')}
  const knownLocal = ['readers','import'].includes(group) ? KnownLocal : null
  if (knownLocal !== null) {
    // Both launchers must resolve the same disposable Known Folder, including
    // the pristine list command. Never pass a library or LocalAppData override.
    for (const name of ['USERPROFILE','HOME','TEMP','TMP']) {
      assert.ok(isAbsolute(process.env[name]))
      env[name] = process.env[name]
    }
    assert.equal(knownLocal,join(env.USERPROFILE,'AppData','Local'))
    assert.equal(fs.realpathSync.native(knownLocal),knownLocal)
    assert.equal(fs.lstatSync(join(knownLocal,'Tames'),{throwIfNoEntry:false}),undefined)
  }
  assert.equal(fs.realpathSync.native(dirname(stage)),fs.realpathSync.native(dirname(base)))
  // The PowerShell harness creates this root with a protected owner-only ACL.
  // Copy its children individually so the root retains that descriptor.
  assert.ok(fs.lstatSync(stage).isDirectory())
  assert.equal(fs.realpathSync.native(stage),stage)
  assert.deepEqual(fs.readdirSync(stage),[])
  verifyWindowsStage(base,pin,launcher)
  for (const name of fs.readdirSync(base))
    fs.cpSync(join(base,name),join(stage,name),{recursive:true,errorOnExist:true,force:false})
  verifyWindowsStage(stage,pin,launcher)
  const cwd = join(stage,'inputs'), exe = join(stage,'tames.exe')
  const read = name => fs.readFileSync(join(stage,name),'utf8')
  const hash = file => checksum(fs.readFileSync(file))
  const put = (name,data) => fs.writeFileSync(join(cwd,name),data,{flag:'wx'})
  function compile(flags) {
    execFileSync(join(bin,'gcc.exe'),flags,{cwd,timeout:30000,
      env:{...env,PATH:bin+';'+env.PATH,TMP:cwd,TEMP:cwd}})
  }
  assert.deepEqual(fs.readFileSync(join(cwd,'launcher.c')),launcherSource())
  const changes = qualificationSources(group,read,knownLocal)
  const files = {}
  for (const file of fs.readdirSync(stage,{recursive:true,withFileTypes:true})) {
    if (!file.isFile()) continue
    const path = join(file.parentPath,file.name)
    const name = relative(stage,path).replaceAll('\\','/')
    if (name === 'tames.exe' || /^(inputs|images)\//.test(name)) continue
    if (Object.hasOwn(changes,name)) fs.writeFileSync(path,changes[name])
    files[name] = hash(path)
  }
  for (const [name,source] of Object.entries(changes)) assert.equal(files[name],checksum(source))
  assert.equal(files['registration.json'],pin)
  put('bootstrap.h',bootstrapHeader(files))
  compile(launcherFlags)
  fs.copyFileSync(join(cwd,'tames.exe'),exe)
  console.log(JSON.stringify({group,launcher:hash(exe),bootstrap:hash(join(cwd,'bootstrap.h')),
    changes:Object.fromEntries(Object.keys(changes).map(name => [name,files[name]]))}))
  put('Generated.gba',rom)
  put('Second.gba',other)
  const options = {cwd,env,encoding:'utf8',timeout:45000,stdio:'pipe'}
  function execute(command,args,status,options) {
    const result = spawnSync(command,args,options)
    assert.ifError(result.error)
    assert.equal(result.signal,null)
    assert.equal(result.status,status,group+' '+args[0]+' '+result.status+' '+result.stderr)
    return result
  }
  function launch(mode,status = 0) {
    const {stdout} = execute(exe,[mode],status,options)
    if (status === 73) {
      assert.equal(JSON.parse(read('inputs/marker')).group,group)
      console.log(JSON.stringify({group,exit:status}))
    } else {
      const result = JSON.parse(stdout)
      assert.equal(result.group,group)
      console.log(stdout.trim())
    }
  }
  function list(pending = false) {
    const {stdout,stderr} = execute(join(base,'tames.exe'),['list','--json'],pending ? 1 : 0,options)
    const report = JSON.parse(stdout)
    if (pending) {
      assert.equal(report.ok,false)
      assert.match(stderr,/Cannot read the library safely/)
    } else {
      assert.equal(stderr,'')
      assert.equal(report.games.length,1)
      assert.equal(report.games[0].id,'gba:'+digest.slice(0,8))
      assert.equal(report.games[0].played,group === 'readers')
    }
    console.log(JSON.stringify({group,list:pending ? 'refused pending decision' : 'verified'}))
  }

  if (group === 'readers') {
    let outcome
    const running = promisify(execFile)(exe,['start'],options).then(
      value => { outcome = value },error => { outcome = {error} })
    try {
      const until = performance.now()+30000
      while (!fs.existsSync(join(cwd,'listing'))) {
        assert.ifError(outcome?.error)
        assert.ok(!outcome && performance.now() < until,'No live catalog marker')
        await delay(20)
      }
      list(true)
    } finally {
      put('listed','retry')
      await running
    }
    assert.ifError(outcome.error)
    const {stdout} = outcome
    const result = JSON.parse(stdout)
    assert.equal(result.group,group)
    console.log(stdout.trim())
    list()
  } else if (group === 'shell') {
    put('console.c',consoleSource())
    compile(['-std=c11','-m64','-O2','-Wall','-Wextra','-Werror','-static-libgcc','console.c','-o','console.exe'])
    try { execute(join(cwd,'console.exe'),['kill'],0,options) }
    catch (error) {
      if (fs.existsSync(join(cwd,'console-check'))) console.error(read('inputs/console-check'))
      throw error
    }
    assert.equal(JSON.parse(read('inputs/marker')).group,'shell')
    launch('reopen')
  } else if (cuts.includes(group) || group === 'import') {
    launch('start',73)
    if (group === 'import') list(true)
    launch('reopen')
    if (group === 'import') list()
  } else if (group === 'protect') {
    // Inert invalid images in three untrusted locations. The launcher
    // changes directory and strips PATH before starting the real controller.
    put('medium.txt','intact')
    fs.closeSync(fs.openSync(join(cwd,'medium.txt'),'r+'))
    const work = join(cwd,'work'), path = join(cwd,'search')
    for (const dir of [work,path]) fs.mkdirSync(dir)
    for (const dir of [cwd,work,path]) for (const name of ['bridge.dll','shlwapi.dll'])
      fs.writeFileSync(join(dir,name),'WIN33 decoy',{flag:'wx'})
    options.cwd = work
    options.env = {...env,PATH:path+';'+env.PATH}
    launch('start')
    const bridge = join(stage,'images','bridge.dll')
    fs.renameSync(bridge,join(cwd,'original.dll'))
    fs.copyFileSync(join(stage,'images','images.dll'),bridge,fs.constants.COPYFILE_EXCL)
    assert.notEqual(hash(bridge),hash(join(cwd,'original.dll')))
    launch('substituted')
    fs.renameSync(bridge,join(cwd,'substitute.dll'))
    fs.renameSync(join(cwd,'Generated.gba'),join(cwd,'removed.gba'))
    launch('missing')
    assert.equal(read('inputs/medium.txt'),'intact')
  } else {
    launch('start')
    if (group === 'receipt') launch('reopen')
  }
  assert.equal(hash(join(cwd,group === 'protect' ? 'removed.gba' : 'Generated.gba')),digest)
  verifyWindowsStage(base,pin,launcher)
  console.log(JSON.stringify({group,passed:true}))
}

if (import.meta.main) {
  assert.equal(process.argv.length,3)
  await run(process.argv[2])
}
