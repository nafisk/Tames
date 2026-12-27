import {parseCommand} from './cli.mjs'

async function main([launcher,...args]) {
  const request=parseCommand(args,launcher)
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error('Start Tames in an interactive terminal.')
  if (request.kind==='demo' && request.demo==='preview') {
    const {attachPreview}=await import('../diagnostics/player.mjs')
    const {launchPreview}=await import('../diagnostics/preview.mjs')
    return launchPreview(attachPreview())
  }
  const {runApplication}=await import('./application.mjs')
  const result=await runApplication(request)
  if (result.warning) console.error(result.warning)
  if (!result.clean || result.failed) process.exitCode=1
}

export function runController(argv) {
  return main(argv).catch(error=>{
    console.error('tames: '+(error.publicMessage ?? 'Could not start Tames. Run tames doctor for setup checks.')
      .replace(/[\p{Cc}\p{Bidi_Control}]/gu,' '))
    process.exitCode=1
  })
}
