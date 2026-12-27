import {join} from 'node:path'
import {runApplication} from '../../src/app/application.mjs'
import {openCandidateTerminal} from '../../src/terminal/session.mjs'
import {menuFeedback, warmMenuAudio} from '../../src/app/menu-audio.mjs'
import {candidatePages} from '../../src/app/library.mjs'
import {candidateSettings} from '../../src/app/graphics-settings.mjs'
import {resolveLaunch} from '../../src/app/launch.mjs'

const {HOME, TAMES_HOME, TERMGBA_HOME} = process.env
const mode = process.argv[2]
if (!HOME || TAMES_HOME !== join(HOME, 'data') || TERMGBA_HOME !== TAMES_HOME ||
    !['home','play','missing'].includes(mode)) throw Error('Use the isolated menu fixture.')

const request = mode === 'home' ? {kind:'home'} : {kind:'open',path:join(HOME,'Marker.gba')}
const inspect = async () => ({status:'missing'})
const resolve = mode === 'missing' ? (request, options) => resolveLaunch(request,{...options,inspect}) : resolveLaunch
const pages = candidatePages({settingsMenu:candidateSettings,resolve})
try {
  const result = await runApplication(request, {resolve, pages, openSession:openCandidateTerminal,
    audioSink:'offline', openFeedback:options => menuFeedback({...options,open:()=>warmMenuAudio({offline:true})})})
  if (result.failed || !result.clean || mode === 'play' && !result.saved) process.exitCode = 1
} catch (error) {
  if (!error.publicMessage) throw error
  console.error(error.publicMessage)
  process.exitCode = 1
}
