import {copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createV1} from './v1.mjs'

function privateHome(t, original) {
  const dir = mkdtempSync(join(tmpdir(), 'tames-v1-home-'))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  if (!original) return dir
  const copy = join(dir, 'data')
  cpSync(original, copy, {recursive:true, errorOnExist:true, force:false})
  return copy
}

const instant = Date.UTC(2026, 10, 15, 12)
const options = {civilTime:() => instant}

function position(archive, index) {
  const key = archive.schema.fingerprintId(archive.build)
  const entries = index.histories.filter(row => row.fingerprint === key)
  if (entries.length !== 1) throw Error('Expected one three-slot writer history.')
  return entries[0].current
}

// Advance the original session past each save. Replays must agree with this
// uninterrupted run, including what the next A press does to the cartridge.
async function play(archive, dir, path, {manual = false, migrated = false, withUndo = false} = {}) {
  const rom = readFileSync(path)
  const game = {system:'gba', digest:archive.schema.checksum(rom)}
  const lock = archive.locks.lockGame(game, dir)
  let player
  try {
    let index = archive.index.initializeIndex(lock)
    player = archive.mgba.open(rom, options)
    let frame = 0
    if (migrated) {
      const ref = position(archive, index)
      const saved = archive.generations.readGeneration(lock, ref)
      player.restore(archive.snapshot.generationSnapshot(saved, ref))
      frame = saved.manifest.frameNumber
    }
    function advance(count, keys = []) {
      for (let i = 0; i < count; i++) player.step(keys)
      frame += count
    }
    function capture() {
      return archive.snapshot.captureMoment(player, {
        frameNumber:frame, activeMs:frame * 17, capturedAt:instant + frame * 17
      })
    }
    function saveAndContinue() {
      const saved = capture()
      advance(1, ['a'])
      return {saved, next:capture()}
    }
    advance(5)
    advance(2, ['a'])
    advance(30)
    const launch = await archive.activity.reserveLaunch(lock, {direct:true})
    const outcome = await archive.activity.finishLaunch(lock, launch, {
      path, playedAt:instant, presented:true, initial:capture()
    })
    if (outcome.status !== 'target') throw Error('Archived launch failed.', {cause:outcome.cause})
    const slots = []
    if (manual || withUndo) {
      function edit(action, number, fields) {
        const {revision} = archive.index.initializeIndex(lock)
        archive.slots.editSlot(lock, {action, number, revision, ...fields})
      }
      for (const number of [1, 2, 3]) {
        advance(number + 2)
        const point = saveAndContinue()
        edit('save', number, {snapshot:point.saved, name:'Stage ' + number})
        slots.push(point)
      }
      edit('lock', 2)
    }
    advance(7)
    const automatic = saveAndContinue()
    index = archive.index.initializeIndex(lock)
    const parent = position(archive, index)
    const ref = archive.generations.stageGeneration(lock, automatic.saved, parent.id)
    index = archive.index.publishIndex(lock, index, archive.index.checkpointIndex(index, archive.build, ref))
    if (withUndo) {
      const before = capture()
      const result = await archive.slots.loadSlot({
        lock, player, timing:before, writer:archive.writer.saveWriter(lock),
        open:() => archive.mgba.open(rom, options)
      }, {number:2, revision:index.revision, confirmed:'load'})
      if (result.player) player = result.player
      if (result.status !== 'completed') throw Error('The historical slot load failed.', {cause:result.error})
      return {dir, game, path, automatic:slots[1], slots, before}
    }
    return {dir, game, path, automatic, slots}
  } finally {
    player?.close()
    lock.close({abandon:true})
  }
}

export function reopenV1(archive, home, slot) {
  const lock = archive.locks.lockGame(home.game, home.dir)
  let player
  try {
    const index = archive.index.initializeIndex(lock)
    const ref = slot === undefined ? position(archive, index) : index.slots[slot - 1].ref
    const generation = archive.generations.readGeneration(lock, ref)
    const snapshot = archive.snapshot.generationSnapshot(generation, ref)
    player = archive.mgba.open(readFileSync(home.path), options)
    player.restore(snapshot)
    const restored = player.capture()
    player.step(['a'])
    return {index, generation, restored, next:player.capture()}
  } finally {
    player?.close()
    lock.close({abandon:true})
  }
}

const scenarios = ['flat', 'mixed', 'manual', 'clock', 'starter', 'hidden', 'damaged', 'preferences']

export async function createV1Homes(t, archive, {style = 3, only = scenarios} = {}) {
  const requested = new Set(only)
  for (const name of requested) {
    if (!scenarios.includes(name)) throw new RangeError('Unknown v1 home: ' + name)
  }
  const homes = {}
  const flat = requested.has('flat') || requested.has('mixed') ? await createV1(t, style) : null
  if (requested.has('flat')) homes.flat = flat
  if (requested.has('mixed')) {
    const mixedDir = privateHome(t, flat.dir)
    const [converted] = await archive.migration.migrateLibrary(mixedDir)
    if (converted?.status !== 'registered') throw Error('Flat fixture did not migrate.')
    const mixed = await play(archive, mixedDir, flat.path, {migrated:true})
    const other = await createV1(t, 0, archive.cartridges.cartridgeRom('sram'))
    for (const ext of ['.json', '.srm'])
      copyFileSync(join(other.dir, other.id + ext), join(mixedDir, other.id + ext))
    mixed.pending = other.id
    homes.mixed = mixed
  }

  function original(name, rom) {
    const path = join(privateHome(t), name + '.gba')
    writeFileSync(path, rom, {mode:0o600, flag:'wx'})
    return path
  }
  const manual = requested.has('manual') || requested.has('hidden') || requested.has('damaged')
    ? await play(archive, privateHome(t), original('Stage', archive.testRom()), {manual:true})
    : null
  if (requested.has('manual')) homes.manual = manual
  if (requested.has('clock'))
    homes.clock = await play(archive, privateHome(t), original('Clock', archive.cartridges.clockRom()), {withUndo:true})
  if (requested.has('starter'))
    homes.starter = await play(archive, privateHome(t), original('Riverbend', archive.starters.starterById('riverbend').rom()))
  if (requested.has('hidden')) {
    const hidden = {...manual, dir:privateHome(t, manual.dir)}
    await archive.activity.hideGame(hidden.dir, hidden.game)
    homes.hidden = hidden
  }
  if (requested.has('damaged')) {
    // Damage a duplicate only, leaving the original and its automatic position
    // available as controls for the isolated-slot recovery tests.
    const damaged = {...manual, dir:privateHome(t, manual.dir)}
    const lock = archive.locks.lockGame(damaged.game, damaged.dir)
    try {
      const ref = archive.index.initializeIndex(lock).slots[0].ref
      truncateSync(join(lock.dir, 'generations', ref.id, archive.schema.filenames.frame), 1)
    } finally { lock.close() }
    homes.damaged = damaged
  }
  if (requested.has('preferences')) {
    const preferences = privateHome(t)
    const result = archive.settings.openSettings({root:preferences}).edit('user', 'volume', 37)
    if (result.temporaryOnly) throw Error('Archived preferences were not committed.')
    homes.preferences = preferences
  }
  return homes
}
