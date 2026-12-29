import {openView} from '../app/view-channel.mjs'
import {supervise} from '../app/supervisor.mjs'
import {terminalProbes} from './probes.mjs'
import {measurePane, measureCandidatePane} from './pane.mjs'

export async function openTerminal({createView = openView, ...options}) {
  let view
  try {
    view = await createView(options.output)
    const owner = supervise({...options, view})
    return {view, ...owner}
  } catch (error) {
    await Promise.all([view?.disconnect(), options.runner?.disconnect()])
    throw error
  }
}

// Live screens share one keyboard owner. Pending probe replies are never
// forwarded as input, even on the pause menu or during a slow repaint.
export const openMeasuredTerminal = options => measuredSession(options, measurePane)
export const openCandidateTerminal = options => measuredSession(options, measureCandidatePane)

async function measuredSession({onInput, literalText, pane: options = {}, ...config}, measure) {
  // A byte-only session never needs OpenTUI's keyboard parser or its FFI.
  const {terminalInput} = await import('./input.mjs')
  const windows = process.platform === 'win32'
  const pad = windows ? {platform:'win32', verifiedGamepad:(await import('../systems/windows.mjs')).verifiedGamepad} : undefined
  const probes = terminalProbes()
  let pane, focused, canRecheck = false
  const input = terminalInput(event => {
    if (event.type === 'reply') return pane?.observe(event.raw)
    // Ghostty reports its current focus each time the renderer enables
    // mode 1004. An echo must not invalidate the measurement that sent it.
    if (event.type === 'focus') {
      if (event.focused === focused) {
        // A real focus-in can renew a Windows grant lost to a proof failure.
        if (windows && focused) return onInput(event)
        // A reattached client may send focus-in with no preceding blur.
        // Probe once when idle. Even late echoes cannot feed that probe
        // back into itself without intervening input or a real transition.
        if (measure === measurePane && focused && canRecheck && pane?.current) {
          canRecheck = false
          pane.refresh('reconnect').catch(failure)
        }
        return
      }
      const returning = focused === false
      focused = event.focused
      canRecheck = false
      onInput(event)
      if (returning) pane?.refresh('focus').catch(failure)
      return
    }
    canRecheck = true
    onInput(event)
  },{literalText})
  // Claim raw input before OpenTUI emits any queries. Otherwise early
  // responses can be echoed, missed or mistaken for the next measurement.
  const output = {...config.output, deferred: true, currentPane: () => focused === false ? undefined : pane?.current}
  const owner = await openTerminal({...config, output, probes, onBytes: input.push})
  function failure() { return owner.force('measurement') }
  owner.closed.then(() => { pane?.stop(); input.reset() })
  try {
    pane = measure({...options, probes, view: owner.view, failure, startup: output})
    const measured = pane.refresh()
    measured.catch(failure)
    return {...owner, pane, measured, pad}
  } catch (error) {
    // The first size read and invalidation run synchronously, after raw
    // mode is claimed but before the caller has an owner it can close.
    await failure()
    throw error
  }
}
