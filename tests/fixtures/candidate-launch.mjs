// Private controller for the disposable PTY launchers. No installed entry imports it.
import {fork} from 'node:child_process'
import {join} from 'node:path'
import {runApplicationV2} from '../../src/app/application.mjs'
import {parseCandidateCommand} from '../../src/app/cli.mjs'
import {runnerFactory} from '../../src/app/controller.mjs'
import {candidateSettings} from '../../src/app/graphics-settings.mjs'
import {launchPagesV2} from '../../src/app/library.mjs'
import {candidateBuild} from '../../src/systems/mgba/compat.mjs'
import {createRegistry, registry} from '../../src/systems/registry.mjs'
import {openCandidateTerminal} from '../../src/terminal/session.mjs'

const {HOME, TAMES_HOME, TERMGBA_HOME} = process.env
const [launcher, ...args] = process.argv.slice(2)
if (!HOME || TAMES_HOME !== join(HOME,'data') || TERMGBA_HOME !== TAMES_HOME ||
    !process.stdin.isTTY || !process.stdout.isTTY) throw Error('Use the isolated candidate PTY.')

const systems = createRegistry([{profile:registry.profile('gba'),factory:'mgba-gba-candidate',
  bridge:'bridge.dylib',builds:[candidateBuild]}])
const request = parseCandidateCommand(args, launcher, systems)
const pages = launchPagesV2({systems,settingsMenu:candidateSettings})
const openRunner = runnerFactory(systems, (args,options) =>
  fork(new URL('./slot-launch.mjs',import.meta.url),args,options), {allowSlot:true})
const result = await runApplicationV2(request, {root:TAMES_HOME,pages,
  openSession:openCandidateTerminal,openRunner,audioSink:'silent'})
if (result.warning) console.error(result.warning)
if (result.failed || !result.clean || ['open','resume'].includes(request.kind) && !result.saved)
  process.exitCode = 1
