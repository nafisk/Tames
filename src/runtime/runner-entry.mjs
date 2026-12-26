import {registry} from '../systems/registry.mjs'
import {startRunner} from './child.mjs'

startRunner(registry, async system => {
  const {loadAdapter} = await import('../systems/mgba/load.mjs')
  return loadAdapter(system)
})
