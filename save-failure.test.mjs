import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {storageFixture} from './fixtures/storage.mjs'
import {openVerified} from './host/controller.mjs'
import {keypadRom} from './fixtures/keypad.mjs'
import {lockGame} from './storage/lock.mjs'
import {readBackup} from './storage/portable.mjs'
import {peekCatalog} from './library/catalog.mjs'
import {initializeIndex} from './storage/index.mjs'
import {readGeneration} from './storage/generation.mjs'

function setup(t) {
  const f = storageFixture(t)
  const path = join(f.root, 'fixture.gba')
  fs.writeFileSync(path,keypadRom())
  const fail = mode => fs.writeFileSync(join(f.dir,'test-save-fault'), mode, {flag:'wx'})
  const frozen = Promise.withResolvers()
  async function open(during) {
    const options = '--import=' + new URL('./fixtures/save-fault.mjs', import.meta.url)
    for (const [name, value] of Object.entries({NODE_OPTIONS: options, TAMES_HOME: f.dir})) {
      const previous = process.env[name]
      process.env[name] = value
      t.after(() => {
        if (previous === undefined) delete process.env[name]
        else process.env[name] = previous
      })
    }
    const result = await openVerified({kind:'open', path}, {root:f.dir, scripted:true, audioSink:'offline',
      pane:{epoch:1}, onSaveFailure:frozen.resolve, view:{async request(_, msg) {
        during?.()
        const {session, branch, geometry, sequence, ticket} = msg
        return {session, branch, geometry, sequence, ticket, submitted:true}
      }}})
    assert.ok(result.runner, result.screen + ' ' + result.message)
    t.after(() => result.runner.disconnect())
    return result
  }
  return {...f, fail, open, frozen:frozen.promise}
}

for (const mode of ['stage','sync']) test('first save failure retains the lock and exact position through retry: '+mode,
  {timeout:10000}, async t => {
    const f = setup(t)
    const game = await f.open(() => f.fail(mode))
    assert.equal(game.screen, 'recovery')
    const {runner, report} = game
    assert.equal(report.durability,'none')
    assert.match(report.explanation,/No verified save/)
    assert.equal(report.reason,mode === 'sync' ? 'uncertain' : 'save-failed')
    assert.equal(peekCatalog(f.dir).target,null)
    assert.throws(() => lockGame(game.game, f.dir), {code:'EBUSY'})
    const frozen = await runner.request('advance', {}, 1000)
    assert.equal(frozen.audio.running,false)
    assert.equal(frozen.status.activeMs,0)
    assert.ok(frozen.status.reasons.includes('storage'))
    await assert.rejects(runner.request('event',{type:'resolved'}))
    await assert.rejects(runner.close())
    if (mode === 'sync') await assert.rejects(runner.request('recover',{action:'resume-1x'}))
    const copy = join(f.root,'verified')
    await assert.rejects(runner.request('recover',{action:'copy',destination:f.root}))
    assert.equal((await runner.request('status')).saves.recovery.reason,report.reason)
    const saved = await runner.request('recover',{action:'copy',destination:copy})
    assert.equal(saved.result.status, 'copied')
    const {pixels} = frozen.result.frame
    assert.deepEqual(readBackup(copy).payloads.frame, Buffer.from(pixels.buffer,pixels.byteOffset,pixels.byteLength))
    assert.equal(peekCatalog(f.dir).target,null)
    const result = await runner.request('recover',{action:'retry'})
    assert.equal(result.activity.status,'target')
    assert.equal(result.saves.revision,1)
    assert.deepEqual(result.status.reasons,['wake'])
    assert.equal(result.status.frameNumber,frozen.status.frameNumber)
    assert.equal(result.audio.running,false)
    assert.equal((await runner.request('key',{action:'a',down:true})).result,'consumed')
    await runner.close()
  })

for (const mode of ['stage','sync']) test('blur failure survives refocus and rejects unsafe return: '+mode,
  {timeout:10000}, async t => {
    const f = setup(t)
    const {runner} = await f.open()
    const step = await runner.request('advance',{},50)
    assert.ok(step.audio.running)
    f.fail(mode)
    await runner.request('event',{type:'blur'})
    const alert = await f.frozen
    assert.equal(alert.audio.running,false)
    assert.equal(alert.saves.recovery.durability,'verified')
    const focus = await runner.request('event',{type:'focus'})
    assert.ok(focus.status.reasons.includes('storage'))
    assert.equal((await runner.request('key',{action:'fastForward',down:true})).result,'paused')
    const still = await runner.request('advance',{},12000)
    assert.equal(still.saves.sequence,alert.saves.sequence)
    assert.equal(still.status.frameNumber,step.status.frameNumber)
    if (mode === 'sync') await assert.rejects(runner.request('recover',{action:'resume-1x'}))
    const resolved = await runner.request('recover',{action:mode === 'stage' ? 'resume-1x' : 'retry'})
    assert.deepEqual(resolved.status.reasons,['wake'])
    assert.equal(resolved.status.speed,1)
    assert.equal((await runner.request('key',{action:'a',down:true})).result,'consumed')
    await runner.close()
  })

test('an explicit discard requires confirmation and leaves the last good generation intact', {timeout:10000}, async t => {
  const f = setup(t)
  const game = await f.open()
  const {runner} = game
  await runner.request('advance',{},50)
  f.fail('stage')
  await runner.request('event',{type:'blur'})
  await f.frozen
  await assert.rejects(runner.request('recover',{action:'confirm-exit'}))
  assert.throws(() => lockGame(game.game, f.dir), {code:'EBUSY'})
  const exit = await runner.request('recover',{action:'confirm-exit',confirmed:true})
  assert.equal(exit.result.outcome,'discarded')
  await runner.closed
  const lock = lockGame(game.game,f.dir)
  try {
    const index = initializeIndex(lock)
    assert.equal(readGeneration(lock,index.histories[0].current).manifest.frameNumber,1)
  } finally { lock.close() }
})

test('a broken catalog after reservation cannot turn a committed game into a failed save', async t => {
  const f = setup(t)
  const game = await f.open(() => fs.writeFileSync(join(f.dir,'library.json'),'damaged'))
  assert.equal(game.screen,'game')
  assert.equal(game.first.activity.durable,true)
  assert.match(game.warning,/Game saved\. Recent games need repair\./)
  assert.equal(game.first.recovery,undefined)
  await game.runner.close()
})

test('a committed launch can retry writer setup without spending its ticket twice', async t => {
  const f = setup(t)
  const game = await f.open(() => f.fail('reopen'))
  assert.equal(game.screen, 'recovery')
  assert.equal(game.report.durability,'verified')
  const catalog = peekCatalog(f.dir)
  assert.ok(catalog.target)
  const {runner} = game
  await assert.rejects(runner.request('recover',{action:'resume-1x'}))
  const retry = await runner.request('recover',{action:'retry'})
  assert.equal(retry.activity.status,'target')
  assert.equal(retry.saves.revision,1)
  assert.deepEqual(retry.status.reasons,['wake'])
  assert.deepEqual(peekCatalog(f.dir),catalog)
  await runner.close()
})

test('safe return after an initial staging failure permits a later durable save', async t => {
  const f = setup(t)
  const {runner, game} = await f.open(() => f.fail('stage'))
  const resumed = await runner.request('recover',{action:'resume-1x'})
  assert.equal(resumed.result.outcome,'unsaved')
  assert.deepEqual(resumed.status.reasons,['wake'])
  assert.equal(peekCatalog(f.dir).target,null)
  await runner.request('key',{action:'a',down:true})
  const final = await runner.request('advance',{},100)
  await runner.close()
  const lock = lockGame(game,f.dir)
  try {
    const index = initializeIndex(lock)
    assert.equal(readGeneration(lock,index.histories[0].current).manifest.frameNumber,final.status.frameNumber)
  } finally { lock.close() }
})
