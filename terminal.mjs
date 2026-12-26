#!/usr/bin/env -S node --experimental-ffi
import {parseCommand, help} from './src/app/cli.mjs'

export async function openTerminal(options) {
  const {openView} = await import('./src/app/controller.mjs')
  const {supervise} = await import('./src/app/supervisor.mjs')
  let view
  try {
    view = await openView(options.output)
    const owner = supervise({...options, view})
    return {view, ...owner}
  } catch (error) {
    await Promise.all([view?.disconnect(), options.runner?.disconnect()])
    throw error
  }
}

// Live screens share one keyboard owner. Pending probe replies are never
// forwarded as input, even on the pause menu or during a slow repaint.
export async function openMeasuredTerminal({onInput, pane: options = {}, ...config}) {
  const {terminalInput} = await import('./src/terminal/input.mjs')
  const {terminalProbes} = await import('./src/terminal/probes.mjs')
  const {measurePane} = await import('./src/terminal/pane.mjs')
  const probes = terminalProbes()
  let pane, focused = true, canRecheck = true
  const input = terminalInput(event => {
    if (event.type === 'reply') return pane?.observe(event.raw)
    // Ghostty reports its current focus each time the renderer enables
    // mode 1004. An echo must not invalidate the measurement that sent it.
    if (event.type === 'focus') {
      if (event.focused === focused) {
        // A reattached client may send focus-in with no preceding blur.
        // Probe once when idle. Even late echoes cannot feed that probe
        // back into itself without intervening input or a real transition.
        if (focused && canRecheck && pane?.current) {
          canRecheck = false
          pane.refresh('reconnect').catch(failure)
        }
        return
      }
      focused = event.focused
    }
    canRecheck = true
    onInput(event)
    if (event.type === 'focus' && event.focused) pane?.refresh('focus').catch(failure)
  })
  // Claim raw input before OpenTUI emits any queries. Otherwise early
  // responses can be echoed, missed or mistaken for the next measurement.
  const output = {...config.output, deferred: true}
  const owner = await openTerminal({...config, output, probes, onBytes: input.push})
  function failure() { owner.force('measurement') }
  pane = measurePane({...options, probes, view: owner.view, failure, startup: output})
  owner.closed.then(() => { pane.stop(); input.reset() })
  const measured = pane.refresh()
  measured.catch(failure)
  return {...owner, pane, measured}
}

async function main() {
  const request = parseCommand(process.argv.slice(2), process.argv[1])
  if (request.kind === 'help') return console.log(help)
  if (['list', 'doctor', 'config'].includes(request.kind)) {
    const {inspectCommand} = await import('./src/app/inspection.mjs')
    const terminal = request.kind === 'doctor' && !request.json
      ? (await import('./src/terminal/inspection.mjs')).probeForeground() : undefined
    const {out, error} = await inspectCommand(request, {terminal})
    if (out) console.log(out)
    if (error) {
      console.error('tames: ' + error)
      process.exitCode = 1
    }
    return
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw Error('Start Tames in an interactive terminal such as Rex or Ghostty.')

  // Home can import a game before the first runner starts. Identify the
  // controller as a writer from startup, preserving PID and user arguments.
  const {fileURLToPath}=await import('node:url')
  const entry=fileURLToPath(new URL('./src/app/v1-entry.mjs',import.meta.url))
  process.execve(process.execPath,[process.execPath,'--experimental-ffi',entry,'controller',...process.argv.slice(1)],process.env)
}

if (import.meta.main) main().catch(error => {
  console.error('tames: ' + error.message.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' '))
  process.exitCode = 1
})
