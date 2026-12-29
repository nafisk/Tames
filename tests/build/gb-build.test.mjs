import assert from 'node:assert/strict'
import {test} from 'node:test'
import {inspectBuild} from '../../src/app/probe.mjs'
import {fingerprintId} from '../../src/contracts/records.mjs'
import {candidateBuild, gbBuild, gbSettings} from '../../src/systems/mgba/compat.mjs'
import {v2Registry} from '../../src/systems/registry.mjs'
import {expectedSystems} from '../../scripts/verify-release.mjs'

const key = fingerprintId(gbBuild)

test('the frozen GB save fingerprint remains distinct from the installed GBA build', () => {
  assert.equal(key, '0c1234063968ea6acc36d00088602a2e52b086e83a7040b9fb4b43421a13df48')
  assert.deepEqual(v2Registry.ids, expectedSystems)
  assert.equal(v2Registry.has('nes'), false)
  assert.equal(v2Registry.acceptsBuild('gba', key), false)
  assert.deepEqual(expectedSystems, ['gba'])
  assert.equal(gbBuild.revision, candidateBuild.revision)
  assert.equal(gbBuild.abi, 4)
  assert.equal(gbSettings.clock, 'M3C1:model:edge:sub-ms-u16le:civil-ms-u64le:live:latched')
  assert.equal(gbBuild.serialization, 3)
  assert.deepEqual(gbSettings.models, {gb:'DMG', gbc:'CGB'})
  assert.equal(gbSettings.borders, false)
})

for (const system of ['gb','gbc']) test(system + ' saves require the exact build and cannot launch a probe', async t => {
  const rules = v2Registry.saveProfile(system, gbBuild)
  assert.equal(rules.system, system)
  for (const field of Object.keys(gbBuild)) {
    const value = typeof gbBuild[field] === 'number' ? gbBuild[field] + 1 :
      field === 'adapter' ? 'mgba' : '0'.repeat(gbBuild[field].length)
    assert.throws(() => v2Registry.saveProfile(system, {...gbBuild, [field]:value}), {code:'EINCOMPATIBLE'})
  }
  const run = t.mock.fn()
  assert.throws(() => v2Registry.verifyProbeRequest(system), {code:'EUNSUPPORTED'})
  assert.deepEqual(await inspectBuild({system, run}), {status:'incompatible'})
  assert.equal(run.mock.callCount(), 0)
})
