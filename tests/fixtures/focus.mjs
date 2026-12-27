import {join} from 'node:path'
import {runApplication} from '../../src/app/application.mjs'
import {openCandidateTerminal} from '../../src/terminal/session.mjs'

const {HOME, TAMES_HOME, TERMGBA_HOME} = process.env
const [, , path, mode] = process.argv
if (!HOME || TAMES_HOME !== join(HOME, 'data') || TERMGBA_HOME !== TAMES_HOME ||
    path !== join(HOME, 'Marker.gba') || !['auto', 'blocks'].includes(mode) || process.argv.length !== 4)
  throw Error('Use the isolated focus matrix.')

const request = {kind:'open', path, flags:mode === 'blocks' ? {video:'blocks'} : {}}
const result = await runApplication(request, {openSession:openCandidateTerminal, audioSink:'offline'})
if (!result.clean || !result.saved || result.failed || result.reason !== 'detach') process.exitCode = 1
