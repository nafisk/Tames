#!/usr/bin/env -S node --experimental-ffi
import {parseCommand, help} from './src/app/cli.mjs'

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
