// Private controller for the disposable PTY launchers. No installed entry imports it.
import {candidateTrial} from './candidate-trial.mjs'
import {openRunner, systems} from './candidate-runner.mjs'
import {join} from 'node:path'
import {runApplicationV2} from '../../src/app/application.mjs'
import {parseCandidateCommand} from '../../src/app/cli.mjs'
import {candidateSettings} from '../../src/app/graphics-settings.mjs'
import {launchPagesV2} from '../../src/app/library.mjs'
import {inspectCandidateAudio} from '../../src/app/probe.mjs'
import {openCandidateTerminal} from '../../src/terminal/session.mjs'

const {HOME, TAMES_HOME, TERMGBA_HOME} = process.env
const [launcher, ...args] = process.argv.slice(2)
if (!HOME || TAMES_HOME !== join(HOME,'data') || TERMGBA_HOME !== TAMES_HOME ||
    !process.stdin.isTTY || !process.stdout.isTTY) throw Error('Use the isolated candidate PTY.')

const request = parseCandidateCommand(args, launcher, systems)
const pages = launchPagesV2({systems,settingsMenu:candidateSettings,positions:{systems,run:candidateTrial}})
const result = await runApplicationV2(request, {root:TAMES_HOME,pages,
  openSession:openCandidateTerminal,openRunner,audioSink:'silent',audioProbe:inspectCandidateAudio})
if (result.warning) console.error(result.warning)
if (result.failed || !result.clean || ['open','resume'].includes(request.kind) && !result.saved)
  process.exitCode = 1
