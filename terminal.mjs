#!/usr/bin/env -S node --experimental-ffi
import {parseCommand, help} from './cli.mjs'

export async function openTerminal(options) {
  const {openView} = await import('./host/controller.mjs')
  const {supervise} = await import('./host/supervisor.mjs')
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
  const {terminalInput} = await import('./terminal/input.mjs')
  const {terminalProbes} = await import('./terminal/probes.mjs')
  const {measurePane} = await import('./terminal/pane.mjs')
  const probes = terminalProbes()
  let pane
  const input = terminalInput(event => {
    if (event.type === 'reply') return pane?.observe(event.raw)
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
    const {inspectCommand} = await import('./inspection.mjs')
    const terminal = request.kind === 'doctor' && !request.json
      ? (await import('./terminal/inspection.mjs')).probeForeground() : undefined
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

  // Keep the original player isolated until the new session host takes over.
  let arg
  switch (request.kind) {
    case 'auto': break
    case 'home': case 'library': return console.log(help)
    case 'demo': arg = request.demo === 'preview' ? '--preview' : '--test-rom'; break
    case 'open': arg = request.path; break
    case 'resume':
      if (request.id) {
        const {peekCatalog} = await import('./library/catalog.mjs')
        const {resolveId} = await import('./library/query.mjs')
        const row = resolveId(peekCatalog(), request.id)
        if (!row.activity) throw Error('This game has no saved session.')
        throw Error('Open the selected game from the library to resume it.')
      }
      arg = '--resume'
      break
    default: throw Error('Unknown command. Run tames --help.')
  }
  const {attach} = await import('./player.mjs')
  const {launchPreview} = await import('./ui/preview.mjs')
  const player = attach(arg)
  if (!player) return console.log(help)
  player.video = request.flags.video
  await launchPreview(player, request.paused)
}

if (import.meta.main) main().catch(error => {
  console.error('tames: ' + error.message.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' '))
  process.exitCode = 1
})
