import assert from 'node:assert/strict'
import {existsSync, readFileSync, unlinkSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {createPrivateDirectory, writeNew} from '../../src/data/files.mjs'
import {lockCatalog, lockGame, lockGuard, lockSettings, lockUpgrade, protectPublication,
  sessionBusy} from '../../src/data/lock.mjs'

function pending(lock) {
  const finish = protectPublication(lock)
  assert.throws(() => lock.close(), /Retry/)
  lock.assertHeld()
  return finish
}

if (process.platform === 'win32') {
  // Loaded only inside the disposable registered controller by lock.test.
  const root = join(import.meta.dirname,'../../inputs/leases')
  const game = {system:'gba',digest:'a'.repeat(64)}
  createPrivateDirectory(root)
  const first = lockUpgrade(root,false)
  const second = lockUpgrade(root,false,true)
  assert.equal(first.identity(),second.identity())
  const busy = open => assert.throws(open,{code:'EBUSY'})
  busy(() => lockUpgrade(root,true))
  first.close()
  busy(() => lockUpgrade(root,true))
  second.close()
  const setup = lockUpgrade(root,true,true)
  const lease = {...setup,exclusive:true}
  const guards = ['migration','settings','catalog'].map(name => lockGuard(lease,name))
  const catalog = guards[2]
  assert.equal(catalog.initialized(),false)
  catalog.initialize()
  assert.equal(catalog.initialized(),true)
  busy(() => lockSettings(root))
  busy(() => lockCatalog(root))
  for (const guard of guards.reverse()) guard.close()
  setup.close()

  const reader = lockUpgrade(root,false,true)
  const check = lockGuard({...reader,exclusive:false},'catalog',true)
  check.confirmMarker()
  assert.throws(() => check.initialize(), /read-only/)
  check.close()
  assert.equal(sessionBusy(game,root),false)
  assert.equal(existsSync(join(root,'games')),false)
  const owner = lockGame(game,root)
  const path = join(owner.dir,'session.lock')
  const finish = pending(owner)
  writeFileSync(path,'4294967295\n')
  assert.throws(() => unlinkSync(path))
  assert.equal(sessionBusy(game,root),true)
  assert.throws(() => lockGame(game,root),{code:'EBUSY',owner:4294967295})
  owner.assertHeld()
  finish()
  busy(() => lockGame(game,root))
  owner.close()
  assert.equal(sessionBusy(game,root),false)
  assert.equal(readFileSync(path,'utf8'),'4294967295\n')
  lockGame(game,root).close()
  unlinkSync(path)
  writeNew(join(owner.dir,'save'),Buffer.from('keep'))
  assert.throws(() => lockGame(game,root),{code:'ERECOVERY'})
  assert.throws(() => sessionBusy(game,root),{code:'ERECOVERY'})
  assert.equal(existsSync(path),false)
  reader.close()
  for (const [name,open,code] of [['catalog',lockCatalog,'ECATALOG'],['settings',lockSettings,'ERECOVERY'],
    ['windows-upgrade',lockUpgrade,'ERECOVERY']]) {
    const path = join(root,name+'.lock')
    unlinkSync(path)
    assert.throws(() => open(root),{code})
    assert.equal(existsSync(path),false)
  }
  console.log('Windows writer leases passed')
} else {
  process.send('ready')
  process.once('message', request => {
    let lock
    try {
      lock = lockGame(request.retry ?? request)
      if (request.retry) {
        const finish = pending(lock)
        process.once('message', () => {
          lock.assertHeld()
          finish()
          process.send('retried')
        })
      }
      process.on('disconnect', () => lock.close({abandon:true}))
      process.send({dir: lock.dir})
    } catch (error) {
      if (error.code !== 'EBUSY') throw error
      process.send({busy: true, owner: error.owner})
      process.disconnect()
    }
  })
}
