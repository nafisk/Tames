import {join} from 'node:path'
import {fork} from 'node:child_process'
import {runnerFactory} from '../../src/app/controller.mjs'
import {runApplication} from '../../src/app/application.mjs'
import {openCandidateTerminal} from '../../src/terminal/session.mjs'
import {menuFeedback, warmMenuAudio} from '../../src/app/menu-audio.mjs'
import {candidatePages,launchPagesV2} from '../../src/app/library.mjs'
import {candidateSettings} from '../../src/app/graphics-settings.mjs'
import {resolveLaunch,resolveLaunchV2} from '../../src/app/launch.mjs'
import {parseCandidateCommand} from '../../src/app/cli.mjs'
import {createRegistry,registry,systemDescriptor} from '../../src/systems/registry.mjs'
import {candidateBuild} from '../../src/systems/mgba/compat.mjs'
import {resolveSettings} from '../../src/data/settings.mjs'
import {simulated} from './console.mjs'
import {testRunner} from './runner.mjs'

const {HOME, TAMES_HOME, TERMGBA_HOME} = process.env
const mode = process.argv[2]
if (!HOME || TAMES_HOME !== join(HOME, 'data') || TERMGBA_HOME !== TAMES_HOME ||
    !['home','library','play','return-home','memory','missing','archive','import'].includes(mode)) throw Error('Use the isolated menu fixture.')

const request = mode === 'archive' ? parseCandidateCommand(process.argv.slice(3),'tames',registry) :
  mode === 'import' ? {kind:'library'} :
  mode === 'home' || mode === 'library' ? {kind:mode} : {kind:'open',path:join(HOME,'Marker.gba')}
const inspect = async () => ({status:'missing'})
function resolve(request, options) {
  if (mode === 'archive') return resolveLaunchV2(request,options)
  if (mode === 'memory' && request.kind === 'open') return {screen:'ready', root:TAMES_HOME, system:simulated.id,
    settings:resolveSettings({},{},simulated), rom:simulated.probe('memory.sim').rom}
  return resolveLaunch(request, mode === 'missing' ? {...options,inspect} : options)
}
const pages = mode === 'import' || mode === 'archive' ? launchPagesV2({settingsMenu:candidateSettings}) :
  candidatePages({settingsMenu:candidateSettings,resolve})
const systems = createRegistry([systemDescriptor({profile:registry.profile('gba'),model:'gba',
  factory:'mgba-gba',bridge:'bridge.dylib',builds:[candidateBuild]})])
const archiveRunner = runnerFactory(systems,(args,options) =>
  fork(new URL('./slot-launch.mjs',import.meta.url),args,options),{allowSlot:true})
try {
  const result = await runApplication(request, {resolve:pages.resolve ?? resolve, pages, openSession:openCandidateTerminal,
    ...(mode === 'archive' && {openRunner:archiveRunner}),
    ...(mode === 'memory' && {openRunner:testRunner, scripted:true}),
    audioSink:mode === 'archive' ? 'silent' : 'offline',
    openFeedback:options => menuFeedback({...options,open:()=>warmMenuAudio({offline:true})})})
  if (result.failed || !result.clean || mode === 'play' && !result.saved) process.exitCode = 1
} catch (error) {
  if (!error.publicMessage) throw error
  console.error(error.publicMessage)
  process.exitCode = 1
}
