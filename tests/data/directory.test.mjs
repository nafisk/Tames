import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import crypto from 'node:crypto'
import fs, {chmodSync,mkdirSync,readdirSync,realpathSync,symlinkSync,writeFileSync} from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {join} from 'node:path'
import test from 'node:test'
import {pathToFileURL} from 'node:url'
import {directoryBrowser} from '../../src/data/library/directory.mjs'
import {browseDirectory} from '../../src/data/library/list-worker.mjs'
import {storageFixture} from '../fixtures/storage.mjs'

const extensions = ['.gba','.zip']
function fixture(t,options) {
  const {dir,root} = storageFixture(t)
  const cwd = realpathSync.native(dir), home = realpathSync.native(root)
  const browser = directoryBrowser({cwd,home,extensions,...options})
  t.after(() => browser.close())
  return {cwd,home,browser}
}

test('a worker lists folders first, limits files to the profile and never changes process cwd',async t => {
  const before = process.cwd()
  const {cwd,home,browser} = fixture(t)
  for (const name of ['G10.GBA','G2.zip','g.txt','test.gb','escape\n.gba']) writeFileSync(join(cwd,name),'')
  mkdirSync(join(cwd,'Z'))
  symlinkSync('G2.zip',join(cwd,'other.gba'))
  symlinkSync('missing',join(cwd,'broken'))
  const listing = await browser.start()
  assert.deepEqual(listing,{kind:'listing',directory:cwd,entries:[
    {directory:true,name:'Z'},{directory:false,name:'G2.zip'},{directory:false,name:'G10.GBA'}
  ]})
  assert.equal((await browser.submit('other.gba')).kind,'error')
  assert.equal((await browser.submit('test.gb')).kind,'error')
  assert.deepEqual(await browser.submit('G10.GBA'),{kind:'path',path:join(cwd,'G10.GBA')})
  assert.equal(browser.current,listing)
  assert.deepEqual(await browser.submit('ls'),listing)
  assert.equal((await browser.submit('cd')).directory,home)
  assert.equal((await browser.submit('/')).directory,'/')
  if (process.platform === 'darwin') assert.equal((await browser.open('/Volumes')).directory,'/Volumes')
  assert.equal(process.cwd(),before)
})

test('local file links use the same checks as pasted paths',async t => {
  const {cwd,browser} = fixture(t)
  const path = join(cwd,'Lake #2 100% 東京.gba')
  const link = pathToFileURL(path).href
  writeFileSync(path,'')
  await browser.start()
  assert.deepEqual(await browser.submit(link),{kind:'path',path})
  for (const invalid of ['https://example.org/a.gba','file://server/a.gba',link+'?other',
    link+'#other',link+'%0a',link+'%2f',link+'%',link.replace('.gba','.gb')]) {
    assert.equal((await browser.submit(invalid)).kind,'error',invalid)
  }
})

test('failed starts fall back to home, later failures retain the last good view',async t => {
  const {cwd,home,browser} = fixture(t)
  const denied = join(cwd,'denied')
  mkdirSync(denied)
  chmodSync(denied,0)
  try {
    const fallback = directoryBrowser({cwd:process.getuid() ? denied : join(cwd,'gone'),home,extensions})
    t.after(() => fallback.close())
    assert.equal((await fallback.start()).directory,home)
    const view = await browser.start()
    if (process.getuid()) assert.equal((await browser.open(denied)).message,'Permission denied.')
    assert.equal((await browser.submit('cd missing')).message,'Path not found.')
    assert.equal((await browser.open(join(cwd,'missing'))).kind,'error')
    assert.equal(browser.current,view)
  } finally { chmodSync(denied,0o700) }
})

test('readable links allow traversal, but loops and links back to an ancestor do not replace the listing',async t => {
  const {cwd,browser} = fixture(t)
  const target = join(cwd,'target')
  mkdirSync(target)
  symlinkSync('target',join(cwd,'shortcut'))
  symlinkSync('.',join(target,'self'))
  symlinkSync('..',join(target,'back'))
  symlinkSync('cycle',join(target,'cycle'))
  symlinkSync('/',join(target,'root'))
  await browser.start()
  const view = await browser.submit('cd shortcut')
  assert.equal(view.directory,target)
  for (const input of ['self','cd back/','cycle','root']) {
    assert.match((await browser.submit(input)).message,/loop/)
    assert.equal(browser.current,view)
  }
  assert.equal((await browser.submit('..')).directory,cwd)
})

test('a linked home is a valid cd target, while an ordinary link to a parent is still a loop',async t => {
  const {cwd,home} = fixture(t)
  const alias = join(home,'alias')
  symlinkSync(home,alias)
  const b = directoryBrowser({cwd,home:alias,extensions})
  t.after(b.close)
  await b.start()
  assert.equal(b.display(b.current.directory),'~/data')
  assert.equal(b.display(home+'more'),home+'more')
  assert.equal((await b.submit('cd')).directory,home)
  assert.equal(b.display(b.current.directory),'~')
  assert.equal((await b.submit('~/data')).directory,cwd)
  assert.match((await b.open(alias)).message,/loop/)
  assert.equal((await b.submit('cd ~')).directory,home)
})

test('Tab returns editable paths using the real spelling without navigating',async t => {
  const {cwd,browser} = fixture(t)
  mkdirSync(join(cwd,'sub'))
  writeFileSync(join(cwd,'sub','plain.gba'),'')
  writeFileSync(join(cwd,'sub','plain.gb'),'')
  writeFileSync(join(cwd,'sub','Café.GBA'),'')
  const view = await browser.start()
  assert.deepEqual(await browser.complete('sub/PL'),{kind:'completion',text:'sub/plain.gba'})
  for (const text of ['sub/café','sub/cafe\u0301']) {
    const {text:actual} = await browser.complete(text)
    assert.equal(actual.normalize(),'sub/Café.GBA')
    assert.equal((await browser.submit(actual)).kind,'path')
  }
  assert.equal(browser.current,view)
})

test('late listings, completions and worker errors after cancellation cannot replace the visible result',async t => {
  const jobs = []
  const read = (request,signal) => new Promise((resolve,reject) => jobs.push({request,signal,resolve,reject}))
  const {cwd,home,browser} = fixture(t,{read})
  const a = browser.start(), b = browser.open(home)
  assert.ok(jobs[0].signal.aborted)
  jobs[1].resolve({result:{kind:'listing',directory:home,entries:[]}})
  const view = await b
  jobs[0].resolve({result:{kind:'listing',directory:cwd,entries:[]}})
  assert.equal(await a,undefined)
  const c = browser.complete('plain')
  assert.equal(jobs[2].request.directory,home)
  browser.cancel()
  jobs[2].resolve({result:{kind:'completion',text:'plain.gba'}})
  assert.equal(await c,undefined)
  const d = browser.submit('ls')
  browser.close()
  jobs[3].reject(Error('stopped'))
  assert.equal(await d,undefined)
  assert.equal(browser.current,view)
  assert.equal(await browser.start(),undefined)
  const actual = fixture(t).browser
  const cancelled = actual.start()
  actual.close()
  assert.equal(await cancelled,undefined)
})

test('metadata navigation issues zero file reads, hashes or emulator loads',async t => {
  const {cwd:directory,home} = fixture(t)
  writeFileSync(join(directory,'sample.gba'),'')
  let calls = 0
  const unexpected = () => { calls++; throw Error('Unexpected game access') }
  for (const [target,names] of [
    [fs,['openSync','readFileSync','readSync','createReadStream']],
    [fs.promises,['open','readFile']],
    [crypto,['createHash','hash']],
    [childProcess,['exec','execSync','execFile','execFileSync','fork','spawn','spawnSync']],
    [process,['dlopen']]
  ]) for (const name of names) t.mock.method(target,name,unexpected)
  syncBuiltinESMExports()
  try {
    for (const [kind,input,expected] of [['start',null,'listing'],['submit','ls','listing'],
      ['complete','sam','completion'],['submit','sample.gba','path']]) {
      assert.equal((await browseDirectory({kind,input,directory,home,extensions})).kind,expected)
    }
    assert.equal(calls,0)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
})

test('10,000 warm entries produce a sorted, usable listing within the APFS budget',async t => {
  const {cwd,browser} = fixture(t)
  for (let i=0;i<10000;i++) writeFileSync(join(cwd,'file'+i+'.gba'),'')
  assert.equal(readdirSync(cwd).length,10000)
  const start = performance.now()
  const result = await browser.start()
  const elapsed = performance.now()-start
  assert.equal(result.entries.length,10000)
  assert.equal(result.entries[9999].name,'file9999.gba')
  t.diagnostic('10,000 entries including worker startup and transfer in '+elapsed.toFixed(1)+' ms')
  if (process.platform === 'darwin') assert.ok(elapsed <= 200,elapsed+' ms')
})
