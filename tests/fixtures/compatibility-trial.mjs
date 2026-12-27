import {resetTrial, restoreTrial, serveTrial} from '../../src/runtime/trial.mjs'
import {inspectCartridge} from '../../src/systems/cartridge.mjs'
const {loadCandidateAdapter, openCandidateAdapter} = await import('../../src/systems/mgba/load.mjs')

// Only this private test composition can select the staged core.
serveTrial(({ticket, rom, input}) => {
  if (ticket.kind === 'adopt') {
    const {profile} = loadCandidateAdapter(ticket.identity.system)
    const open = () => openCandidateAdapter(ticket.identity, rom)
    return {ticket,result:inspectCartridge({profile,open},rom,input)}
  }
  if (ticket.kind === 'reset') return resetTrial(openCandidateAdapter,{ticket,rom,input})
  if (!['migrate','upgrade','source','restore'].includes(ticket.kind)) throw Error('Unknown candidate trial.')
  return restoreTrial(openCandidateAdapter(ticket.identity, rom), ticket, input)
})
