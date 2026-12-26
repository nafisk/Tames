import {parseCommand} from './cli.mjs'

async function main() {
  const request=parseCommand(process.argv.slice(3),process.argv[2])
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error('Start Tames in an interactive terminal.')
  if (request.kind==='demo' && request.demo==='preview') {
    const {attach}=await import('./src/diagnostics/player.mjs')
    const {launchPreview}=await import('./ui/preview.mjs')
    return launchPreview(attach('--preview'))
  }
  const {runApplication}=await import('./host/application.mjs')
  const result=await runApplication(request)
  if (!result.clean || result.failed) process.exitCode=1
}

if (import.meta.main) main().catch(error=>{
  console.error('tames: '+(error.publicMessage ?? 'Could not start Tames. Run tames doctor for setup checks.')
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu,' '))
  process.exitCode=1
})
