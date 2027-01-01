// A hosted Windows runner has no verified private DLLs or device fixtures.
// Select the portable contracts explicitly and reject missing or skipped tests.
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {countResults} from '../suites.mjs'

const files = ['gba','nes','role'].map(name => 'tests/systems/windows-' + name + '.test.mjs')
const pattern = '^(Windows (gba |nes |adapter |GBA accepts |NES binds |NES composes )|a trial rejects )'
const output = execFileSync(process.execPath, ['--experimental-ffi','--test',
  '--test-reporter=./scripts/suites.mjs','--test-name-pattern='+pattern,...files],
  {cwd:join(import.meta.dirname,'../..'),encoding:'utf8'})
if (countResults(files,output) !== 7) throw Error('Review portable Windows coverage.')
console.log('Seven portable Windows checks passed.')
