// Keep a unique script argument until the v2 cutover. The process list
// must identify a v1 writer even after an in-place update removes this file.
// Never resolve an import from argv, a game path or an IPC message.
if (!import.meta.main) throw Error('Expected a private player entry point.')
const [role, ...args] = process.argv.slice(2)

if (role === 'controller' && !process.send) {
  const {runController} = await import('./app.mjs')
  await runController(args)
} else if (!process.send) {
  throw Error('Private player channel required.')
} else if (role === 'runner' && args.length === 2) {
  const {startRunner} = await import('../runtime/runner-entry.mjs')
  await startRunner()
} else if (role === 'recovery' && !args.length) {
  const {startRecovery} = await import('./recovery.mjs')
  startRecovery()
} else if (role === 'reconcile' && !args.length) {
  const {startReconciliation} = await import('./reconcile.mjs')
  startReconciliation()
} else {
  throw Error('Invalid player role.')
}
