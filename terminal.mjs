#!/usr/bin/env -S node --experimental-ffi
import {parseCommand, help} from './src/app/cli.mjs'

async function main() {
  const request = parseCommand(process.argv.slice(2), process.argv[1])
  if (request.kind === 'help') return console.log(help)
  if (['list', 'doctor', 'config'].includes(request.kind)) {
    const {inspectCommand} = await import('./src/app/inspection.mjs')
    const terminal = request.kind === 'doctor' && !request.json
      ? (await import('./src/terminal/inspection.mjs')).probeForeground() : undefined
    const {out, error} = await inspectCommand(request, {terminal, candidate:true})
    if (out) console.log(out)
    if (error) {
      console.error('tames: ' + error)
      process.exitCode = 1
    }
    return
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    if (request.kind==='open' && /\.zip$/i.test(request.path))
      throw Error('Open a .zip in an interactive terminal or choose an uncompressed .gba file.')
    throw Error('Start Tames in an interactive terminal such as Rex or Ghostty.')
  }

  // Keep our PID while leaving the older player's command names behind.
  const {fileURLToPath}=await import('node:url')
  const entry=fileURLToPath(new URL('./src/app/app.mjs',import.meta.url))
  process.execve(process.execPath,[process.execPath,'--experimental-ffi',entry,'controller',...process.argv.slice(1)],process.env)
}

if (import.meta.main) main().catch(error => {
  console.error('tames: ' + error.message.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' '))
  process.exitCode = 1
})
