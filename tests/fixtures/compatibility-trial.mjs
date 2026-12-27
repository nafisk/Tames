import {resetTrial, restoreTrial, serveTrial} from '../../src/runtime/trial.mjs'
import {openCandidateAdapter} from '../../src/systems/mgba/load.mjs'

// Only this private test composition can select the staged core.
serveTrial(({ticket, rom, input}) => {
  if (ticket.kind === 'reset') return resetTrial(openCandidateAdapter,{ticket,rom,input})
  if (!['upgrade','source','restore'].includes(ticket.kind)) throw Error('Unknown candidate trial.')
  return restoreTrial(openCandidateAdapter(ticket.identity, rom), ticket, input)
})
