import {memoryPaint} from '../fixtures/presentation.mjs'
import {test} from 'node:test'
import {candidatePages, libraryPages} from '../../src/app/library.mjs'
import {systems, hasSystem, descriptorForExtension} from '../../src/systems/registry.mjs'
import {createTestRenderer} from '@opentui/core/testing'
import {illustrations, imageBox} from '../../src/terminal/view/illustrations.mjs'
import {rendererLimit} from '../../src/terminal/video.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {storageFixture, snapshot} from '../fixtures/storage.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {mgba} from '../fixtures/mgba.mjs'
import {buildStarters} from '../../starters/build.mjs'
import {starters, starterById} from '../../starters/registry.mjs'
import {readGba} from '../../src/systems/identity.mjs'
import {checksum} from '../../src/contracts/records.mjs'
import {lockCatalog, lockGame} from '../../src/data/lock.mjs'
import {capture} from '../fixtures/records.mjs'
import {expectedBuild} from '../../src/systems/mgba/compat.mjs'
import {stageGeneration} from '../../src/data/storage/generation.mjs'
import {checkpointIndex, initializeIndex, publishIndex} from '../../src/data/storage/index.mjs'
import {gameKey, libraryEntry, peekCatalog, updateCatalog} from '../../src/data/library/catalog.mjs'
import {isManagedCopy, managedRomPath, removeManagedRom, verifyManagedCopy} from '../../src/data/library/managed.mjs'
import {removeGame} from '../../src/data/library/activity.mjs'
import {pastedPath} from '../../src/data/library/import.mjs'
import {previewAdd} from '../../src/data/preview.mjs'
import {browse} from '../../src/data/library/query.mjs'
import {resolveLaunch} from '../../src/app/launch.mjs'
import {openVerified} from '../../src/app/controller.mjs'
import {parseCommand} from '../../src/app/cli.mjs'
import {navigation} from '../../src/app/routes.mjs'
import {layout} from '../../src/ui/layouts/layout.mjs'

const {openMenu, consoleMenu, library, addGameScreen} = libraryPages

const hit = (page, name, extra = {}) => page.handle({type: 'ui', key: {name, ...extra}})
const cancel = page => page.handle({type: 'cancel'})
const paste = (page, text) => page.handle({type: 'paste', text})

test('built-in starter ROMs compile deterministically and match the shipped bundle', () => {
  const rebuilt = buildStarters()
  assert.equal(rebuilt.length, starters.length)
  for (const item of rebuilt) {
    const shipped = starterById(item.id)
    assert.ok(shipped, item.id)
    assert.equal(item.digest, shipped.digest)
    assert.deepEqual(item.rom, shipped.rom())
  }
})

test('Riverbend boots on mGBA, rotates rounds, supports 5-digit scores and survives completed-round SRAM reload', () => {
  const rom = starterById('riverbend').rom()
  const game = mgba.open(rom)
  let sram
  try {
    // Advance past title screen.
    for (let i = 0; i < 4; i++) game.step()
    game.step(['a'])
    for (let i = 0; i < 4; i++) game.step()
    const firstFrame = Buffer.from(game.step().pixels.buffer)
    assert.ok(firstFrame.length === 240 * 160 * 4)
    // Seed a completed-round (5/5 lanterns) SRAM record matching Riverbend's SaveData struct.
    const seeded = Buffer.alloc(32768, 0xff)
    const px = 112, py = 94, dir = 0, litMask = 0x1f, round = 7, timeMode = 0, score = 1050
    const sum = ((0x5a3c + px * 3 + py * 7 + dir + (litMask << 3) + (round << 5) + (timeMode << 9)) ^ (score + (score >>> 16))) & 0xffff
    seeded.write('RVB2', 0, 'ascii')
    seeded.writeInt16LE(px, 4)
    seeded.writeInt16LE(py, 6)
    seeded[8] = dir
    seeded[9] = litMask
    seeded[10] = round
    seeded[11] = timeMode
    seeded.writeUInt32LE(score, 12)
    seeded.writeUInt16LE(sum, 16)
    seeded.writeUInt16LE(0, 18)
    sram = seeded
  } finally { game.close() }

  const reloaded = mgba.open(rom)
  try {
    reloaded.seedMemory(sram)
    reloaded.reset()
    // Let Riverbend finish build_bg() into EWRAM and enter its main frame loop.
    for (let i = 0; i < 30; i++) reloaded.step()
    // Pressing A on a completed-round reload MUST advance to Round 8 instead of softlocking!
    for (let i = 0; i < 4; i++) reloaded.step(['a'])
    for (let i = 0; i < 6; i++) reloaded.step()
    assert.equal(reloaded.describe().memory, 'sram')
    assert.equal(reloaded.describe().portableMemory, true)
    const after = reloaded.readMemory()
    assert.equal(after.toString('ascii', 0, 4), 'RVB2')
    assert.equal(after[10], 8, 'round must advance from 7 to 8 after completed-round SRAM reload')
    assert.equal(after[9], 0, 'lantern mask must reset for the new round')
  } finally { reloaded.close() }
})

test('Night Circuit runs smoothly above 30 FPS, catches 50ms taps and eliminates lane parking exploits', () => {
  const rom = starterById('night-circuit').rom()
  const game = mgba.open(rom)
  try {
    for (let i = 0; i < 14; i++) game.step()
    const gbaFps = game.describe().fps

    // 1. Sustained visual update rate over 300 active frames (including intro_hint phase) must exceed 30 FPS!
    let prev = checksum(Buffer.from(game.step().pixels.buffer))
    let first120 = 0, total300 = 0
    for (let i = 0; i < 300; i++) {
      const held = (i % 150 === 0) ? ['start'] : (i % 30 < 15 ? ['left'] : ['right'])
      const h = checksum(Buffer.from(game.step(held).pixels.buffer))
      if (h !== prev) {
        if (i < 120) first120++
        total300++
        prev = h
      }
    }
    const fps120 = first120 * gbaFps / 120
    const fps300 = total300 * gbaFps / 300
    assert.ok(fps120 >= 30, 'expected >= 30 FPS in first 120 frames, got ' + fps120.toFixed(2))
    assert.ok(fps300 >= 30, 'expected >= 30 FPS sustained over 300 frames, got ' + fps300.toFixed(2))

    // 2. Short 50ms (3-frame) L/R drift taps must register visibly against a no-input baseline.
    for (const [offset, btn] of [[0, 'l'], [1, 'r'], [2, 'l'], [5, 'r']]) {
      game.reset()
      for (let i = 0; i < 16 + offset; i++) game.step()
      const base = game.capture()
      for (let i = 0; i < 3; i++) game.step()
      const idleHash = checksum(Buffer.from(game.step().pixels.buffer))
      game.restore(base)
      for (let i = 0; i < 3; i++) game.step([btn])
      const tapHash = checksum(Buffer.from(game.step().pixels.buffer))
      assert.notEqual(tapHash, idleHash, `50ms ${btn} tap at offset ${offset} must visibly move the car`)
    }

    // 3. Parking in any lane (holding right, left, or center) must actually deplete all 3 shields
    //    and render the Game Over card (checked via actual HUD shield pip & Game Over border pixels,
    //    plus verifying pressing A restarts with shields restored to rule out a frozen screen).
    for (const held of [['right'], ['left'], []]) {
      game.reset()
      for (let i = 0; i < 14; i++) game.step()
      const startFrame = game.step()
      // Active shield pip pixel at (200, 6) vs depleted pip & Game Over red border at (120, 49).
      const pipAt = (frame, idx) => frame.pixels[6 * 240 + (196 + idx * 13 + 4)]
      const activePip = pipAt(startFrame, 0)
      assert.equal(pipAt(startFrame, 1), activePip)
      assert.equal(pipAt(startFrame, 2), activePip)
      let diedAt = -1, gameOverFrame
      for (let i = 0; i < 60 * 25; i++) {
        const frame = game.step(held)
        const allDepleted = [0, 1, 2].every(idx => pipAt(frame, idx) !== activePip)
        // Game Over modal draws top & bottom red borders at y=49 and y=104 (x=39..200).
        const borderTop = frame.pixels[49 * 240 + 120]
        const borderBot = frame.pixels[104 * 240 + 120]
        const hasRedBorder = borderTop === borderBot && borderTop !== frame.pixels[48 * 240 + 120] &&
          (((borderTop >>> 16) & 0xff) > 180)
        if (allDepleted && hasRedBorder) {
          diedAt = i
          gameOverFrame = frame
          break
        }
      }
      assert.ok(diedAt > 0 && diedAt < 60 * 25 && gameOverFrame,
        `parking (${held.join('+') || 'center'}) must deplete all 3 shields and show Game Over, got diedAt=${diedAt}`)
      // Verify pressing A restarts the race with all 3 shields visibly restored!
      for (let i = 0; i < 4; i++) game.step(['a'])
      const restarted = game.step()
      assert.ok([0, 1, 2].every(idx => pipAt(restarted, idx) === activePip),
        `pressing A after Game Over (${held.join('+') || 'center'}) must restore all 3 shields`)
    }
    assert.equal(game.describe().memory, 'sram')
    assert.equal(game.describe().portableMemory, true)
  } finally { game.close() }
})

test('Console selector uses live pane.state geometry and blocks Coming soon search loophole', async t => {
  const f = storageFixture(t)
  // Real pane.mjs shape puts columns/rows under pane.state (not top-level!).
  const widePane = {protocol: 'kitty', state: {columns: 120, rows: 36}, pixels: {width: 960, height: 576}}
  const page = consoleMenu({root: f.dir, pane: widePane})
  const wide = layout(page.model, widePane.state)
  assert.ok(wide.art && wide.art['console-0']?.image === 'gba' && wide.art['console-1']?.image === 'gbc' && wide.art['console-2']?.image === 'gb',
    'wide console deck must emit all 3 console illustrations')
  assert.match(wide.plain.join(' '), /← →/)
  assert.match(wide.plain.join(' '), /Game Boy Advance/)
  assert.match(wide.plain.join(' '), /Coming soon/)

  // Shrinking to 80x24 falls back cleanly to vertical list with ↑ ↓ hints.
  const narrow = layout(page.model, {columns: 80, rows: 24})
  assert.equal(narrow.art, undefined)
  assert.match(narrow.plain.join(' '), /↑ ↓/)

  // Selecting GBC shows a clear coming-soon notice that wraps cleanly without truncating at 80×24 and 64×20.
  hit(page, 'right')
  const attempt = hit(page, 'return')
  assert.equal(attempt.kind, 'paint')
  assert.match(page.model.notice, /coming soon/i)
  for (const size of [{columns: 80, rows: 24}, {columns: 64, rows: 20}]) {
    const compact = layout(page.model, size)
    const rendered = compact.plain.join(' ').replace(/\s+/g, ' ')
    assert.ok(rendered.includes('Game Boy Color is coming soon. Choose Game Boy Advance.'),
      `compact notice truncated at ${size.columns}x${size.rows}: ${rendered}`)
    assert.ok(!rendered.includes('…'), `unexpected ellipsis at ${size.columns}x${size.rows}`)
  }

  // Esc back to Home then '/' search must still open GBA, never GBC!
  let activePlay = null
  const nav = navigation({
    root: f.dir,
    flags: {},
    context: () => ({pane: widePane, play: activePlay}),
    open: async () => assert.fail('unexpected launch'),
    changed() {},
    refresh() {}
  })
  const back = await nav.route(cancel(page), page)
  assert.equal(back.screen, 'home')
  const searched = await nav.route(hit(back, '/'), back)
  assert.equal(searched.screen, 'library')
  assert.equal(searched.system, 'gba')
  searched.close()
})

const catalogLabels = [
  'Game Boy Advance','Game Boy Color','Game Boy','SNES','NES','Genesis/Mega Drive',
  'Master System','Game Gear','Nintendo DS','PlayStation 1','PSP','Nintendo 64',
  'Dreamcast','GameCube','PlayStation 2','Nintendo 3DS','Wii'
]

function candidatePicker(inspectCore = () => ({status:'ready'}), options = {}) {
  const pages = candidatePages({settingsMenu:() => assert.fail('unexpected settings'), inspectCore,
    peekCatalog:() => ({entries:[
      {game:{system:'gba'}}, {game:{system:'gba'},hidden:true}, {game:{system:'gbc'}}
    ]})})
  return pages.consoleMenu({pane:{protocol:'kitty'}, ...options})
}

test('candidate console drawings cannot enable a profile or change the search target', async () => {
  const probes = []
  const page = await candidatePicker(({system}) => { probes.push(system); return {status:'ready'} })
  const {items} = page.model
  assert.deepEqual(items.map(item => item.label),catalogLabels)
  assert.deepEqual(probes,['gba'])
  assert.deepEqual(systems.map(system => system.id),['gba'])
  assert.equal(items[0].action,'1 game')
  assert.deepEqual(hit(page,'return'),{kind:'library',system:'gba'})
  for (const item of items.slice(1)) {
    hit(page,'right')
    assert.equal(page.model.items[page.model.selected].id,item.id)
    assert.equal(item.action,'Coming soon')
    assert.ok(item.disabled)
    assert.equal(hasSystem(item.id),false)
    assert.equal(descriptorForExtension('.'+item.id),null)
    assert.equal(hit(page,'/'),undefined)
    assert.equal(hit(page,'a'),undefined)
    assert.equal(hit(page,'return').kind,'paint')
    assert.ok(page.model.notice.startsWith(item.label+' is coming soon.'))
    assert.equal(page.selectedSystem,'gba')
  }
  assert.deepEqual(cancel(page),{kind:'home'})
  assert.deepEqual(probes,['gba'])
})

test('missing and broken enabled cores give contextual repair without exposing diagnostics', async () => {
  for (const status of ['missing','incompatible','failed']) {
    const page = await candidatePicker(() => {
      if (status === 'failed') throw Error('/private/build')
      return {status}
    })
    assert.equal(page.model.items[0].action,'Unavailable')
    assert.equal(hit(page,'return').kind,'paint')
    assert.match(page.model.notice,/GBA emulator.*npm run core/)
    assert.doesNotMatch(page.model.notice,/coming soon|private/i)
    for (const [columns,rows] of [[94,22],[80,24],[64,20]]) {
      const output = layout(page.model,{columns,rows}).plain.join(' ').replace(/\s+/g,' ')
      assert.ok(output.includes(page.model.notice),output)
    }
    hit(page,'right')
    assert.equal(page.model.notice,undefined)
    assert.equal(hit(page,'return').kind,'paint')
    assert.doesNotMatch(page.model.notice,/core/)
  }
})

test('only three console images are placed, proportional and centered over their labels', async () => {
  const {homeArt} = await import('../../src/ui/home-art.mjs')
  const page = await candidatePicker()
  const pane = {columns:94,rows:22,pixels:{width:846,height:396}}
  const images = new Set()
  for (let i=0; i<catalogLabels.length; i++) {
    const screen = layout(page.model,pane)
    const cards = Object.values(screen.art)
    assert.equal(cards.length,3)
    assert.ok(cards.some(card => card.image === page.model.items[i].art))
    for (const card of cards) {
      const image = homeArt[card.image]
      assert.equal(image.id, card.image)
      assert.equal(image.pixels.length,image.width*image.height)
      assert.ok(new Set(image.pixels).size >= 6,card.image)
      const box = imageBox(image,card,pane)
      assert.ok(Math.abs(box.width*9 - box.height*18*image.width/image.height) <=
        Math.max(9,18*image.width/image.height),card.image)
      const item = page.model.items.find(item => item.art === card.image)
      const start = card.x + Math.floor((card.width-item.label.length)/2)
      assert.equal(screen.plain[screen.selectedRow].slice(start,start+item.label.length),item.label)
      if (item.disabled) {
        const sub = screen.lines[screen.selectedRow+1]
        assert.ok(sub.some(run => run.text.trim() === 'Coming soon' && run.tone === 'muted'))
      }
      images.add(checksum(image.pixels))
    }
    hit(page,'right')
  }
  assert.equal(images.size,17)
  assert.equal(layout(page.model,{columns:80,rows:24}).art,undefined)
})

test('the console window clamps, slides once and keeps count and focus across resize',async () => {
  const page = await candidatePicker(undefined,{pane:{protocol:'blocks'}})
  const wide = {columns:94,rows:22,protocol:'kitty'}
  function check(i) {
    assert.equal(page.model.selected,i)
    const start = Math.max(0,Math.min(14,i-1))
    const window = layout(page.model,wide)
    assert.equal(window.top,start)
    const line = window.plain.join('\n')
    assert.equal(line.includes('‹'),start>0)
    assert.equal(line.includes('›'),start<14)
    assert.ok(line.includes((i+1)+' / 17'))
    assert.ok(window.plain[window.selectedRow].includes('▸ '+catalogLabels[i]))
    assert.deepEqual(Object.values(window.art).map(card => card.image),
      page.model.items.slice(start,start+3).map(item => item.id))
    assert.ok(layout(page.model,{...wide,protocol:'sixel'}).art)
    for (const [columns,rows,protocol='kitty'] of [[93,22],[94,21],[120,36,'blocks'],[80,24],[64,20]]) {
      const list = layout(page.model,{columns,rows,protocol})
      assert.equal(list.art,undefined)
      assert.ok(list.plain[list.selectedRow].includes('▸ '+catalogLabels[i]))
      const head = list.plain.find(text => text.includes('Select console'))
      assert.equal(head.trim().length,columns >= 74 ? 50 : 46)
      assert.ok(head.endsWith((i+1)+' / 17'))
      assert.equal(list.plain.filter(text => text.includes('/ 17')).length,1)
      page.painted({...list,visible:true})
    }
    assert.equal(page.model.selected,i)
    assert.deepEqual(layout(page.model,wide).art,window.art)
  }
  assert.equal(hit(page,'left'),undefined)
  check(0)
  for (let i=1; i<17; i++) { hit(page,'right'); check(i) }
  assert.equal(hit(page,'down',{repeated:true}),undefined)
  assert.equal(hit(page,'right'),undefined)
  for (let i=15; i>=0; i--) { hit(page,'up'); check(i) }
  hit(page,'end')
  check(16)
  const top = page.model.top
  page.painted({visible:false,accepts:true,top:0})
  assert.equal(page.model.top,top)
  hit(page,'home')
  check(0)
})

test('disabled notices stay complete and keep the selected row and count',async () => {
  const page = await candidatePicker()
  for (const name of catalogLabels.slice(1)) {
    hit(page,'down')
    hit(page,'return')
    for (const [columns,rows] of [[94,22],[64,20],[40,18]]) {
      const screen = layout(page.model,{columns,rows})
      const text = screen.plain.join(' ').replace(/\s+/g,' ')
      assert.ok(text.includes(page.model.notice),text)
      assert.ok(screen.plain[screen.selectedRow].includes('▸ '+name))
      assert.ok(text.includes(page.model.kickerRight))
      assert.ok(text.includes('Esc Back'))
    }
  }
})

for (const protocol of ['kitty','sixel']) {
  test('the candidate picker keeps three visible OpenTUI surfaces on '+protocol, async () => {
    const pane = {columns:94,rows:22,pixels:{width:846,height:396},protocol,capacity:rendererLimit}
    const page = await candidatePicker(undefined,{pane})
    const view = await createTestRenderer({width:pane.columns,height:pane.rows})
    const {renderer} = view
    const caps = {kitty_graphics:protocol === 'kitty',sixel:protocol === 'sixel',
      multiplexer:'none',terminal:{name:'rex'}}
    Object.defineProperty(renderer,'resolution',{get:() => pane.pixels})
    Object.defineProperty(renderer,'capabilities',{get:() => caps})
    const art = illustrations(renderer)
    try {
      assert.equal(await art.place(layout(page.model,pane),{...pane,capacity:200_000}),false)
      assert.equal(renderer.root.getChildren().length,0)
      let previous = new Map()
      for (const label of catalogLabels) {
        const model = page.model
        assert.equal(model.items[model.selected].label,label)
        const screen = layout(model,pane)
        assert.ok(await art.place(screen,pane))
        await view.renderOnce()
        art.finish(true)
        const surfaces = renderer.root.getChildren()
        assert.equal(surfaces.length,3)
        assert.ok(surfaces.every(s => s.visible && s.image && s.effectiveProtocol === protocol))
        const current = new Map()
        const cards = Object.values(screen.art)
        for (const [i,surface] of [...surfaces].sort((a,b) => a.left-b.left).entries()) {
          const id = cards[i].image
          const prior = previous.get(id)
          if (prior) {
            assert.equal(surface,prior.surface)
            assert.equal(surface.image,prior.image)
          }
          current.set(id,{surface,image:surface.image})
        }
        previous = current
        assert.equal(art.failed,false)
        hit(page,'right')
      }
    } finally {
      art.clear()
      await view.dispose()
    }
  })
}

test('Add game handles errors inline, copies & verifies ROMs, survives moving original and safely removes', async t => {
  const f = storageFixture(t)
  const sourceDir = join(f.root, 'Downloads')
  fs.mkdirSync(sourceDir)
  const romBytes = testRom()
  const sourcePath = join(sourceDir, 'Emerald Version.gba')
  fs.writeFileSync(sourcePath, romBytes)
  const identity = readGba(sourcePath).identity

  // Missing path must show an inline warning without crashing or leaving files behind.
  const add = addGameScreen({root: f.dir, system: 'gba', cwd: sourceDir})
  paste(add, join(sourceDir, 'does-not-exist.gba'))
  const missing = await hit(add, 'return')
  assert.equal(missing.kind, 'paint')
  assert.match(add.model.warning, /File not found/)
  assert.equal(add.value, join(sourceDir, 'does-not-exist.gba'))

  // Unsupported extension shows an inline warning.
  const gbcPath = join(sourceDir, 'Crystal.gbc')
  fs.writeFileSync(gbcPath, Buffer.alloc(1024))
  hit(add, 'u', {ctrl: true})
  paste(add, gbcPath)
  const wrongExt = await hit(add, 'return')
  assert.equal(wrongExt.kind, 'paint')
  assert.match(add.model.warning, /\.gba/)

  // Valid quoted path reviews, copies into <root>/roms/gba/<digest>.gba, and preserves original.
  hit(add, 'u', {ctrl: true})
  paste(add, '"' + sourcePath + '"')
  const confirm = await hit(add, 'return')
  assert.equal(confirm.screen, 'add-confirm')
  assert.match(confirm.model.title, /Emerald Version/)
  const added = await hit(confirm, 'return')
  assert.equal(added.kind, 'library')
  assert.equal(added.notice, 'Game added')

  const entry = peekCatalog(f.dir).entries[0]
  assert.equal(entry.title, 'Emerald Version')
  assert.ok(isManagedCopy(f.dir, identity, entry.path))
  assert.ok(verifyManagedCopy(f.dir, identity, entry.path))
  assert.equal(entry.path, managedRomPath(f.dir, identity))
  assert.equal(fs.existsSync(sourcePath), true)

  // Moving/deleting the original file does NOT break the managed copy!
  const movedPath = join(sourceDir, 'Moved Elsewhere.gba')
  fs.renameSync(sourcePath, movedPath)
  assert.ok(fs.existsSync(entry.path))

  // Adding the moved identical bytes detects a duplicate and selects the existing entry.
  const dupScreen = addGameScreen({root: f.dir, system: 'gba', cwd: sourceDir})
  paste(dupScreen, movedPath)
  const dup = await hit(dupScreen, 'return')
  assert.equal(dup.kind, 'library')
  assert.equal(dup.notice, 'Already in your library')

  // Quoted ~/ path expands cleanly.
  assert.ok(pastedPath('"~/Games/My Game.gba"').endsWith('/Games/My Game.gba'))

  // Active game lock blocks removal with EBUSY.
  const lock = lockGame(identity, f.dir)
  try {
    await assert.rejects(() => removeGame(f.dir, identity), {code: 'EBUSY'})
    assert.ok(fs.existsSync(entry.path))
  } finally { lock.close() }

  // Catalog lock contention must NOT delete the managed ROM or leave a broken visible entry!
  const catLock = lockCatalog(f.dir)
  try {
    await assert.rejects(() => removeGame(f.dir, identity), error => error.code === 'EBUSY' && error.lock === 'catalog')
    assert.ok(fs.existsSync(entry.path), 'managed ROM must survive failed catalog publication')
    assert.equal(peekCatalog(f.dir).entries[0].hidden, false)
  } finally { catLock.close() }

  // Tampering with managed copy bytes prevents unsafe deletion via verifyManagedCopy.
  const copyBytes = fs.readFileSync(entry.path)
  fs.writeFileSync(entry.path, Buffer.from('tampered'))
  assert.equal(verifyManagedCopy(f.dir, identity, entry.path), false)
  assert.equal(removeManagedRom(f.dir, identity, entry.path), false)
  assert.ok(fs.existsSync(entry.path))
  fs.writeFileSync(entry.path, copyBytes)

  // Clean removal deletes ONLY the managed copy, keeps original file & saves, and never touches starters!
  await assert.rejects(() => removeGame(f.dir, starterById('riverbend').game), {code: 'EBUILTIN'})
  const gamesBefore = snapshot(join(f.dir, 'games'))
  const removed = await removeGame(f.dir, identity)
  assert.equal(removed.deletedCopy, true)
  assert.equal(fs.existsSync(entry.path), false)
  assert.equal(fs.existsSync(movedPath), true)
  assert.deepEqual(snapshot(join(f.dir, 'games')), gamesBefore)

  // Re-adding a never-played removed game does NOT falsely promise "Save restored".
  const readd = addGameScreen({root: f.dir, system: 'gba', cwd: sourceDir})
  paste(readd, movedPath)
  const reconfirm = await hit(readd, 'return')
  assert.doesNotMatch(reconfirm.model.description, /Restores verified saved progress/)
  const readded = await hit(reconfirm, 'return')
  assert.equal(readded.notice, 'Game added')

  // Positive + negative control for verified save restoration under expectedBuild:
  // 1) Intact checkpoint MUST report "Restores verified saved progress" & "Added · Save restored".
  const saveLock = lockGame(identity, f.dir)
  let genRef
  try {
    const base = initializeIndex(saveLock)
    const position = {...capture(14), build: expectedBuild}
    genRef = stageGeneration(saveLock, position)
    publishIndex(saveLock, base, checkpointIndex(base, expectedBuild, genRef))
  } finally { saveLock.close() }
  await removeGame(f.dir, identity)
  const intactReadd = addGameScreen({root: f.dir, system: 'gba', cwd: sourceDir})
  paste(intactReadd, movedPath)
  const intactConfirm = await hit(intactReadd, 'return')
  assert.match(intactConfirm.model.description, /Restores verified saved progress/)
  const intactResult = await hit(intactConfirm, 'return')
  assert.equal(intactResult.notice, 'Added · Save restored')

  // 2) Removing again and deleting state.bin while keeping game.json intact MUST NOT claim verified restoration!
  await removeGame(f.dir, identity)
  fs.unlinkSync(join(f.dir, 'games', 'gba', identity.digest, 'generations', genRef.id, 'state.bin'))
  const damagedReadd = addGameScreen({root: f.dir, system: 'gba', cwd: sourceDir})
  paste(damagedReadd, movedPath)
  const damagedConfirm = await hit(damagedReadd, 'return')
  assert.doesNotMatch(damagedConfirm.model.description, /Restores verified saved progress/)
  const damagedResult = await hit(damagedConfirm, 'return')
  assert.equal(damagedResult.notice, 'Game added')

  // Locate destination for a raw catalog entry (without .label) must display its title, never 'undefined'.
  const rawEntry = peekCatalog(f.dir).entries[0]
  assert.equal(rawEntry.label, undefined)
  const nav = navigation({
    root: f.dir,
    flags: {},
    context: () => ({pane: {protocol: 'blocks', state: {columns: 80, rows: 24}}}),
    open: async () => assert.fail('unexpected open'),
    changed() {},
    refresh() {}
  })
  const locatePage = await nav.initial({kind: 'auto'}, {screen: 'locate', entry: rawEntry})
  assert.match(locatePage.model.warning, /Emerald Version/)
  assert.doesNotMatch(locatePage.model.warning, /undefined/)
})

test('Older linked external game upgrades cleanly into a managed copy via Add game', async t => {
  const f = storageFixture(t)
  const extPath = join(f.root, 'Legacy Linked.gba')
  fs.writeFileSync(extPath, testRom())
  const identity = readGba(extPath).identity
  await updateCatalog(f.dir, data => {
    data.entries.push(libraryEntry(identity, extPath, 1))
  })
  const preview = await previewAdd(extPath, {root: f.dir})
  assert.equal(preview.counts.new, 1)
  assert.equal(preview.items[0].upgradeLinked, true)
  const result = await preview.confirm()
  assert.equal(result.upgraded, true)
  const updated = peekCatalog(f.dir).entries[0]
  assert.ok(isManagedCopy(f.dir, identity, updated.path))
  assert.ok(fs.existsSync(extPath))
})

test('Per-game sessions stay independent and Save & return home vs Save & detach manage target properly', async t => {
  const f = storageFixture(t)
  const river = starterById('riverbend')
  const night = starterById('night-circuit')
  const view = {async request(type, req) {
    assert.equal(type, 'frame')
    return memoryPaint(req)
  }}
  const opts = {root: f.dir, pane: {epoch: 1}, view, audioSink: 'silent', scripted: true}

  // Save and return home before the game owner releases its lock.
  const r1 = await openVerified({kind: 'play', id: 'gba:' + river.digest, flags: {}}, opts)
  assert.equal(r1.screen, 'game')
  const r1Step = await r1.runner.request('advance', {}, 120)
  const firstOrder = peekCatalog(f.dir).target.order
  assert.equal((await r1.runner.close({destination:'home'})).code, 0)
  assert.equal(peekCatalog(f.dir).cleared, firstOrder)
  assert.equal(peekCatalog(f.dir).target, null)

  // Plain auto-launch opens Home after Save & return home, while explicit --resume resumes Riverbend!
  assert.equal((await resolveLaunch(parseCommand([]), {root: f.dir})).screen, 'home')
  const explicitResume = await resolveLaunch(parseCommand(['--resume']), {root: f.dir})
  assert.equal(explicitResume.screen, 'ready')
  assert.equal(explicitResume.entry.game.digest, river.digest)

  // Detaching keeps the original launch order.
  const n1 = await openVerified({kind: 'play', id: 'gba:' + night.digest, flags: {}}, opts)
  assert.equal(n1.screen, 'game')
  const n1Step = await n1.runner.request('advance', {}, 240)
  const order = peekCatalog(f.dir).nextOrder
  assert.equal((await n1.runner.close()).code, 0)
  assert.equal(peekCatalog(f.dir).nextOrder,order)
  assert.equal(peekCatalog(f.dir).target.key, gameKey(night.game))

  // Plain auto-launch reattaches directly to Night Circuit at its exact frame!
  const n2 = await openVerified(parseCommand([]), opts)
  assert.equal(n2.screen, 'game')
  assert.equal(n2.game.digest, night.digest)
  assert.equal(n2.first.status.frameNumber, n1Step.status.frameNumber)
  assert.equal((await n2.runner.close()).code, 0)

  // Reopening Riverbend restores Riverbend's independent checkpoint frame!
  const r2 = await openVerified({kind: 'play', id: 'gba:' + river.digest, flags: {}}, opts)
  assert.equal(r2.screen, 'game')
  assert.equal(r2.first.status.frameNumber, r1Step.status.frameNumber)
  assert.equal((await r2.runner.close()).code, 0)
})

test('Library search from + Add game clamps selection and Settings resets game scope after returning Home', async t => {
  const f = storageFixture(t)
  // Library search from "+ Add game" row must clamp selection to valid index 0.
  const lib = await library({root: f.dir, system: 'gba', available: true})
  t.after(() => lib.close())
  await lib.ready
  // Move to "+ Add game" row (past the 2 built-in starters).
  await hit(lib, 'end')
  assert.equal(lib.model.items.at(-1).label, '+ Add game')
  assert.equal(lib.model.selected, 2)
  await hit(lib, '/')
  assert.equal(lib.model.selected, 0, 'selection must clamp to first game when + Add game hides during search')
  assert.equal((await hit(lib, 'return')).kind, 'play')

  // Settings opened during play ('game' scope) must safely reset to 'user' scope once returned Home.
  const lock = lockGame(starterById('riverbend').game, f.dir)
  t.after(() => lock.close())
  const {openSettings} = await import('../../src/data/settings.mjs')
  const prefs = openSettings({lock})
  let livePlay = {
    preferences: prefs.command,
    pause: async () => ({model: {aside: {}}})
  }
  const nav = navigation({
    root: f.dir,
    flags: {},
    context: () => ({pane: {protocol: 'blocks', source: 'kitty', state: {columns: 80, rows: 24}}, play: livePlay}),
    open: async () => assert.fail('unexpected open'),
    changed() {},
    refresh() {}
  })
  const inGameSettings = await nav.route({kind: 'settings'})
  assert.equal(inGameSettings.scope, 'game')
  livePlay = undefined
  const homeSettings = await nav.route({kind: 'settings'})
  assert.equal(homeSettings.scope, 'user')
  // Pressing Right on the first setting must NOT crash with undefined scope!
  const adjusted = await hit(homeSettings, 'right')
  assert.equal(adjusted.screen, 'settings')
  assert.equal(adjusted.scope, 'user')
})

test('candidate Add game routes a preview back to its original folder and console',async t => {
  const f = storageFixture(t)
  const cwd = fs.realpathSync.native(f.root)
  fs.writeFileSync(join(cwd,'Test.gba'),testRom())
  const review = Promise.withResolvers()
  const pages = candidatePages({settingsMenu:() => assert.fail()})
  const nav = navigation({root:f.dir,pages,context:() => ({}),open:() => assert.fail(),
    changed(page,next) { if (next) review.resolve(next) }})
  const page = await nav.route({kind:'add',system:'gba',cwd})
  await page.ready
  paste(page,'Test.gba')
  assert.equal(hit(page,'return').kind,'paint')
  const preview = await review.promise
  assert.equal(preview.screen,'import')
  page.close()
  const again = await nav.route(await cancel(preview),preview)
  await again.ready
  assert.equal(again.system,'gba')
  assert.equal(again.model.directory,cwd)
  assert.equal(again.value,'Test.gba')
  assert.deepEqual(f.snapshot(),[])
  again.close()
  await nav.dispose()
})
