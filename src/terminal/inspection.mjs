import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {isatty} from 'node:tty'
import {terminalProbes, graphicsProbe} from './probes.mjs'

// Never initialize the renderer, put a TTY in raw mode through Node, or
// print the captured bytes. The helper checks foreground status on all
// three handles and writes only to the controlling terminal.
export function probeForeground() {
  if (!isatty(0) || !isatty(1) || process.stdin.isRaw || process.stdin.listenerCount('data')) return {}
  const probes = terminalProbes({passive: true}), graphics = graphicsProbe()
  const command = Buffer.concat([probes.begin(0), Buffer.from('\x1b[<u'), graphics.query])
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
