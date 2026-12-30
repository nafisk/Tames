#!/usr/bin/env -S node --experimental-ffi
import {fstatSync} from 'node:fs'
import {v2Registry, windowsView} from './src/systems/registry.mjs'
import {parseCandidateCommand, commandHelp} from './src/app/cli.mjs'

// Node 26 gives FFI no warning code. Filter only its default printer,
// keeping user warning listeners and all other diagnostics intact.
function screenWarnings() {
  const print = process.rawListeners('warning').find(fn => fn.name === 'onWarning')
  if (print) {
    process.off('warning', print)
    process.prependListener('warning', warning => {
      if (warning.name === 'ExperimentalWarning' && warning.code === undefined &&
          warning.message === 'FFI is an experimental feature and might change at any time') return
      print(warning)
    })
  }
}

if (import.meta.url.endsWith('?screen')) screenWarnings()

async function main() {
  const request = parseCandidateCommand(process.argv.slice(2), process.argv[1], v2Registry)
  if (request.kind === 'help') return console.log(commandHelp(v2Registry))
  const inspection = ['list', 'doctor', 'config'].includes(request.kind)
  if (process.platform === 'win32') {
    if (inspection || request.kind === 'recover' ? windowsView?.files : process.stderr.isTTY) screenWarnings()
  }
  if (inspection) {
    if (request.kind === 'doctor' && process.platform === 'win32' && windowsView?.files) {
      const {windowsController} = await import('./src/app/app.mjs')
      await windowsController()
    }
    const {inspectCommand} = await import('./src/app/inspection.mjs')
    const terminal = request.kind === 'doctor' && !request.json && process.platform !== 'win32'
      ? (await import('./src/terminal/inspection.mjs')).probeForeground() : undefined
    const {out, error} = await inspectCommand(request, {terminal, candidate:true, registry:v2Registry})
    if (out) console.log(out)
    if (error) {
      console.error('tames: ' + error)
      process.exitCode = 1
    }
    return
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw Error(process.platform === 'win32' ? 'Start Tames in Windows Terminal.' :
      'Start Tames in an interactive terminal such as Rex or Ghostty.')
  }
  if (process.platform === 'win32') {
    const {runController} = await import('./src/app/app.mjs')
    return runController(process.argv.slice(1))
  }

  // Keep our PID while leaving the older player's command names behind.
  const {fileURLToPath}=await import('node:url')
  const entry=fileURLToPath(new URL('./src/app/app.mjs',import.meta.url))
  // The controller's ESM workers inherit --import even though their stderr is a pipe.
  const args = [process.execPath, '--experimental-ffi']
  if (request.kind !== 'recover' && process.stderr.isTTY && fstatSync(1).rdev === fstatSync(2).rdev)
    args.push('--import=' + import.meta.url + '?screen')
  process.execve(process.execPath,[...args,entry,'controller',...process.argv.slice(1)],process.env)
}

if (import.meta.main) main().catch(error => {
  console.error('tames: ' + error.message.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' '))
  process.exitCode = 1
})
