import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {isatty} from 'node:tty'
import {setTimeout as delay} from 'node:timers/promises'
import {claimKeyboard} from '../app/controller.mjs'
import {terminalProbes, graphicsProbe} from './probes.mjs'

// Pop the keyboard flags in the same write, even when the terminal never answers.
function query(probes, graphics) {
  return Buffer.concat([probes.begin(0), Buffer.from('\x1b[<u'), graphics.query])
}

async function windowsConsole({input = process.stdin, output = process.stdout} = {}) {
  if (!input.isTTY || !output.isTTY || input.isRaw || input.rawMode || input.readableFlowing || input.readableLength) return {}
  const probes = terminalProbes({passive:true}), graphics = graphicsProbe()
  let release, start, pending = '', size = 0, failed = false
  function fail() { failed = true }
  function observe(bytes) {
    const elapsed = performance.now() - start
    if (failed || !(elapsed < 300)) return
    size += bytes.length
    if (size > 8192) return fail()
    const replies = pending + bytes.toString('latin1')
    let end = 0
    for (const match of replies.matchAll(/\x1b\[[0-9?;]{1,100}[tcu]/g)) {
      probes.observe(match[0], elapsed)
      graphics.observe(match[0])
      end = match.index + match[0].length
    }
    pending = replies.slice(end)
  }
  input.on('error',fail)
  output.on('error',fail)
  try {
    release = claimKeyboard(input, observe)
    start = performance.now()
    if (!failed) output.write(query(probes, graphics))
    await delay(310)
  } catch { fail() }
  finally {
    try { release?.() } catch { fail() }
    input.off('error',fail)
    output.off('error',fail)
  }
  return failed ? {} : {...probes.result(Infinity), graphics:graphics.result()}
}

export function probeForeground(options) {
  if (process.platform === 'win32') return windowsConsole(options)
  // The Unix helper checks foreground status and writes only to the controlling terminal.
  if (!isatty(0) || !isatty(1) || process.stdin.isRaw || process.stdin.listenerCount('data')) return {}
  const probes = terminalProbes({passive: true}), graphics = graphicsProbe()
  const command = query(probes, graphics)
  const helper = fileURLToPath(new URL('../../.native/tty-probe', import.meta.url))
  const result = spawnSync(helper, [command.toString()], {
    stdio: [0, 'pipe', 'ignore', 1], maxBuffer: 8192, timeout: 1200
  })
  if (result.status !== 0 || result.error) return {}
  const pattern = /\x1b(?:\[[0-9?;$]{1,100}[ytcu]|_G[^\x1b]{1,256}\x1b\\)/g
  for (const [raw] of result.stdout.toString('latin1').matchAll(pattern)) {
    probes.observe(raw, 0)
    graphics.observe(raw)
  }
  return {...probes.result(320), graphics: graphics.result()}
}
