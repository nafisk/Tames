import {lockGame} from '../../src/data/lock.mjs'

process.send('ready')
process.once('message', identity => {
  let lock
  try {
    lock = lockGame(identity)
    process.on('disconnect', () => lock.close())
    process.send({dir: lock.dir})
  } catch (error) {
    if (error.code !== 'EBUSY') throw error
    process.send({busy: true, owner: error.owner})
    process.disconnect()
  }
})
