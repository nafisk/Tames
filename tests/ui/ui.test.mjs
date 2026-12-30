import test from 'node:test'
import {candidatePages,libraryActions,libraryPages} from '../../src/app/library.mjs'
import {candidateSettings} from '../../src/app/graphics-settings.mjs'
import {candidateRecovery} from '../../src/app/recovery.mjs'
import {candidateRecoveryMenu} from '../../src/ui/screens/recovery.mjs'
import {openCurrentWriter} from '../../src/data/upgrade/replay.mjs'
import {pastedPath} from '../../src/data/library/import.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {identifyGba} from '../../src/systems/identity.mjs'
import {registry} from '../../src/systems/registry.mjs'
import {recoveryFailure} from '../../src/data/storage/recovery.mjs'
import {navigation, playSession, recoveryMenu} from '../../src/app/routes.mjs'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {pathField} from '../../src/ui/decision.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {storageFixture} from '../fixtures/storage.mjs'
import {openView} from '../../src/app/controller.mjs'
import {themePalette} from '../../src/contracts/themes.mjs'
import {layout,cellTools,screenText} from '../../src/ui/layouts/layout.mjs'
import {inputFocus} from '../../src/ui/controls/focus.mjs'
import {memoryPaint} from '../fixtures/presentation.mjs'
import {paintScreen} from '../../src/ui/screen.mjs'

const {openMenu} = libraryPages

// Stable models from the pre-redesign layout. The snapshots include exact
// text, styled chunks, focus, scroll, artwork rectangles and visible actions.
const footer = [{key:'↑ ↓',label:'Move'},{key:'Enter',label:'Choose'},{key:'Esc',label:'Back'}]
const samples = {
  home:{mode:'home',title:'Tames',selected:1,aside:{art:'home'},footer,
    items:['Select console','Settings','Quit'].map(label=>({label}))},
  consoles:{mode:'deck',title:'Select console',selected:1,aside:{art:'deck'},footer,
    notice:'Choose Game Boy Advance.',
    items:[{label:'Game Boy Advance',art:'gba',action:'3 games'},
      {label:'Game Boy Color',art:'gbc',action:'Coming soon',disabled:true},
      {label:'Game Boy',art:'gb',action:'Coming soon',disabled:true}]},
  library:{title:'Game Boy Advance',kickerRight:'120 games',selected:89,top:41,total:120,itemOffset:24,
    field:{before:'東京 a\u0301',after:' 🗝️'},aside:{art:'frame',label:'Played 12 min'},footer,
    items:Array.from({length:96},(_,i)=>({label:(i+24)+' 東京🗝️a\u0301'.repeat(12),action:i===65?'Resume':'Play'}))},
  settings:{title:'Settings',kickerRight:'This game',fixedNote:true,description:'Adjust volume.',
    aside:{pairs:[['A','Z'],['B','X']],label:'Controls'},selected:1,footer,
    items:[{label:'Renderer',action:'Sharp'},{label:'Volume',meter:'████░░',action:'60%',groupBreak:true}]},
  confirm:{mode:'form',title:'Restore checkpoint',consequence:'Preserve a backup before replacing this position.',
    items:[{label:'Cancel'},{label:'Restore'}],selected:0,footer}
}

// Zero-based focus row, highlighted text and action in compact and wide panes.
const focusRows = {
  home:[[10,'▸ Settings'],[29,'Settings']],
  consoles:[[7,'▸ Game Boy Color','Coming soon'],[31,'▸ Game Boy Color','Coming soon']],
  library:[[14,'▸ 89'+' 東京🗝️a\u0301'.repeat(6)+'…','Resume'],[50,'▸ 89'+' 東京🗝️a\u0301'.repeat(3)+' 東…','Resume']],
  settings:[[8,'▸ Volume','████░░ 60%'],[26,'▸ Volume','████░░ 60%']],
  confirm:[[9,'▸ Cancel'],[27,'▸ Cancel']]
}

function checkLayout(name,model,columns,rows,i) {
  const page = layout(model,{columns,rows})
  const plain = screenText(page,false)
  const {selectedRow,selected,top,count} = page
  assert.equal(page.accepts,true,'layout must accept input')
  assert.equal(selected,model.selected,'focused item')
  const [row,label,action] = focusRows[name][i]
  assert.equal(selectedRow,row,'focused row')
  assert.ok(page.plain[row]?.trim(),'expected visible text on focused row '+row)
  const runs = page.lines[row]
  const deck = name==='consoles' && page.wide
  const tone = name==='home' || deck ? 'selected' : 'pill'
  const highlight = runs.filter(run=>run.tone===tone).map(run=>run.text).join('').trim()
  const value = deck ? page.lines[row+1][selected] : runs.find(run=>run.tone==='pillAction')
  assert.equal(value?.text.trim(),action,'visible action on focused item '+selected)
  assert.equal(highlight,label,'focused text with '+tone+' style')
  if (name==='library') {
    assert.deepEqual([top,top+count-1],i ? [44,89] : [80,89],'first and last visible game')
    assert.match(page.plain[row],/89 東京.*Resume/)
    assert.equal(page.plain.find(line=>line.includes('|'))?.trim(),'東京 a\u0301| 🗝️','search cursor')
  }
  const text = plain.split('\n')
  assert.equal(text.length,page.plain.length,'plain row count')
  const hints = text.findLast(line=>line.trim())?.trim().replace(/ +/g,' ')
  assert.equal(hints,(deck ? '← →' : '↑ ↓')+' Move Enter Choose Esc Back','footer shortcuts')
  for (const [index,line] of text.entries()) {
    assert.equal(line,page.plain[index],'plain row '+index)
    assert.doesNotMatch(line,/\x1b|\uFFFD/,'escape or broken character on row '+index+' '+JSON.stringify(line))
  }
  const styled = screenText({...page,palette:themePalette('riptide')},true)
  const digest = createHash('sha256').update(JSON.stringify([page,plain,styled])).digest('hex')
  if (digest!==snapshots[name][i]) {
    const art = Object.keys(page.art ?? {}).join(', ') || 'none'
    assert.fail('Layout snapshot changed with focus intact. Row '+row+' '+JSON.stringify(page.plain[row].trim())+
      ', tones '+runs.map(run=>run.tone).join(', ')+', top '+top+', count '+count+', art '+art)
  }
}

// The original 225d1f2 snapshots used Amber. Switching to Riptide changed only
// foreground and background colors. Pin the palette across future default changes.
const snapshots = {
  home:[
    'ac70a4c9eb798ce8b655da9b0825e0fd0ee8fff135b65e34d780e3a2c1720732',
    '2e680a31aeec2bf20f8162823432d83dc71543590576c9340681da153b3606fb'
  ],
  consoles:[
    '936def79b44df3979ee1a72fd715323bbb733584a9db068af5028198b416bb6e',
    '20a4ade2d966499aecfb72ed320954b00d57057ebe132c4bb9b7e48d65d0527e'
  ],
  library:[
    '820c72232ad8b78983b9a5abfe2d624973d2d603591a24fcb1beee24f8b3d508',
    '1a673e6795914d06c20c38bc6b54950caf6c117f8d1b40babf3b42df6bd837f3'
  ],
  settings:[
    'b339617b42d92764e2d19f488068d1215a38471cf8c9404cff657cb8b48e8258',
    '4887f1fce5c7e77d35ce14fd081c56af04572baa4facf3740f46ec60c1a4175d'
  ],
  confirm:[
    '8c28765e0157b8819b9dcfcdf24bb4dce931010d50806497b15e0e9b84223153',
    '29e26dec0d604f53cdaf58844e2d97945b84888c788747f96cee88c77978777b'
  ]
}

for (const [name,model] of Object.entries(samples)) {
  for (const [i,[columns,rows]] of [[64,20],[209,56]].entries()) {
    test(name+' preserves focus, text and style at '+columns+' × '+rows, () => {
      checkLayout(name,model,columns,rows,i)
    })
  }
}

const library = {
  title:'Library', subtitle:'Recently played', playing:true, selected:89, color:false,
  items:Array.from({length:100},(_,i) => ({label:i+' 東京🗝️'.repeat(50), action:i===89?'Resume':'Play'})),
  hint:'↑ ↓ Move    Enter Choose    Esc Back',aside:{label:'Last saved frame',lines:['Picture']}
}
const sizes = [[209,56],[80,24],[64,20],[11,5],[12,4]]
for (const [columns,rows] of sizes) test('OpenTUI text-only capture at '+columns+' × '+rows,async t => {
  const {root} = storageFixture(t)
  const path = join(root,'capture')
  const fd = fs.openSync(path,'w')
  const view = await openView({fd,width:columns,height:rows})
  fs.closeSync(fd)
  t.after(() => view.disconnect())
  const receipt = await view.request('screen',{epoch:2,model:library})
  assert.ok(receipt.submitted)
  assert.equal(receipt.epoch,2)
  assert.equal(receipt.columns,columns)
  assert.equal(receipt.rows,rows)
  const same = await view.request('screen',{epoch:3,model:library})
  assert.ok(same.submitted)
  const colored = await view.request('screen',{epoch:4,model:{...library,title:'Favourites',color:true}})
  assert.equal(colored.submitted,true)
  await view.close()
  const raw = fs.readFileSync(path,'utf8')
  const page = layout(library,{columns,rows})
  assert.equal(page.plain.length,rows)
  for (const line of page.plain) assert.ok(cellTools().width(line) <= columns)
  assert.doesNotMatch(raw,/\x1b_Ga=T/)
  if (columns<12 || rows<5) {
    assert.equal(receipt.accepts,false)
    assert.match(raw,/Enlarge/)
    assert.match(raw,/Detach/)
    assert.doesNotMatch(raw,/Resume/)
  } else {
    assert.equal(receipt.wide,columns===209)
    assert.equal(receipt.accepts,true)
    assert.ok(receipt.top>0 && receipt.top+receipt.count>89)
    assert.match(page.plain[page.selectedRow],/▸ 89 東京.*Resume/)
    assert.match(raw,/Resume/)
    assert.match(raw,/89/)
    assert.match(raw,/Enter/)
    // OpenTUI may skip spaces with absolute cursor moves on a diff.
    const text = raw.replace(/\x1b\[[0-9;?]*[a-z]/gi,'').replace(/\s/g,'')
    assert.equal(text.includes('Lastsavedframe'),columns===209)
  }
})

test('untrusted names stay on one line and graphemes do not split or hide actions', () => {
  const {clip,width} = cellTools()
  assert.equal(clip('a\u0301bcd',2),'a\u0301…')
  assert.equal(clip('森森森',4),'森…')
  const name = '\x1b[31m\n\u202e東京\t👩🏽‍🌾'.repeat(12)
  for (const widthMethod of ['wcwidth','unicode','unicode-wide']) {
    for (const columns of [12,18,33,64,113,209]) {
      const page = layout({...library,items:[{label:name,action:'Play'}]}, {columns,rows:30,widthMethod})
      assert.match(page.plain[page.selectedRow],/▸ .*Play/)
      for (const row of page.plain) {
        assert.ok(cellTools(widthMethod).width(row) <= columns)
        assert.doesNotMatch(row,/[\p{Cc}\p{Bidi_Control}]/u)
      }
    }
  }
  assert.equal(width('東京'),4)
})

function paintHarness() {
  const focus = inputFocus({source:'kitty',resolve:k=>k.name==='d'?'detach':'a'})
  focus.push('confirm')
  const calls = []
  const view = {request(_,data) {
    const job = Promise.withResolvers()
    calls.push({finish:(fields={}) => job.resolve({...memoryPaint(data),...fields})})
    return job.promise
  }}
  const paint = () => paintScreen(view,focus,library)
  const size = (columns,rows) => focus.route({type:'resize',columns,rows},0)
  function tap(name) {
    const result = focus.route({type:'key',key:{name,eventType:'press'}},1)
    focus.route({type:'key',key:{name,eventType:'release'}},2)
    return result
  }
  return {focus,paint,calls,size,tap}
}

test('only the newest acknowledged screen accepts input after a resize',async () => {
  const {paint,calls,tap,size,focus} = paintHarness()
  const old = paint()
  size(11,5)
  calls[0].finish()
  assert.equal((await old).visible,false)
  assert.equal(tap('return'),undefined)
  assert.equal(tap('d'),undefined) // An unseen confirmation cannot detach.
  focus.failure(true)
  assert.equal(tap('d'),undefined)
  const tiny = layout({...library,failed:true},{columns:11,rows:5})
  assert.match(tiny.plain.join(' '),/Save failed.*Enlarge/)
  assert.doesNotMatch(tiny.plain.join(' '),/Detach/)
  size(80,24)
  assert.equal(tap('return'),undefined)
  const obsolete = paint(), next = paint()
  calls[1].finish()
  assert.equal((await obsolete).visible,false)
  assert.equal(tap('return'),undefined)
  calls[2].finish()
  assert.equal((await next).visible,true)
  assert.equal(tap('return').owner,'recovery')
})

test('a clipped consequence or failed repaint cannot authorize a confirmation',async () => {
  const model = {title:'Discard',consequence:'Unsaved progress will be lost.',items:[{label:'Exit'},{label:'Cancel'}]}
  const page = layout(model,{columns:12,rows:5})
  assert.equal(page.accepts,false)
  assert.match(page.plain.join(' '),/Enlarge/)
  const full = layout(model,{columns:64,rows:20})
  assert.equal(full.accepts,true)
  assert.match(full.plain.join(' '),/Unsaved progress will be lost/)
  const {paint,calls,tap} = paintHarness()
  const dropped = paint()
  calls[0].finish({submitted:false})
  assert.equal((await dropped).visible,false)
  assert.equal(tap('return'),undefined)
  const clipped = paint()
  calls[1].finish({accepts:false})
  await clipped
  assert.equal(tap('return'),undefined)
  assert.equal(tap('escape').type,'cancel')
})

test('a burst of resizes submits only the current screen after a stalled repaint',async () => {
  const {paint,calls,size,tap} = paintHarness()
  const jobs = Array.from({length:100},(_,i) => {
    size(64+i,24)
    return paint()
  })
  assert.equal(calls.length,1)
  calls[0].finish()
  assert.equal((await jobs[0]).visible,false)
  assert.equal(calls.length,2)
  assert.equal(tap('return'),undefined)
  calls[1].finish()
  const results = await Promise.all(jobs)
  assert.equal(results.filter(row => row.visible).length,1)
  assert.equal(results.at(-1).visible,true)
  assert.equal(tap('return').owner,'confirm')
})

import {repairMenu} from '../../src/ui/screens/home.mjs'
import {checkSetup, previewSettings, settingsMenu} from '../../src/app/preferences.mjs'
import {parseCommand} from '../../src/app/cli.mjs'
import {imageBox} from '../../src/terminal/view/illustrations.mjs'
import {homeArt} from '../../src/ui/home-art.mjs'
import {candidateBuild, gbBuild} from '../../src/systems/mgba/compat.mjs'
import {expectedSystems} from '../../scripts/verify-release.mjs'
import {libraryEntry,updateCatalog} from '../../src/data/library/catalog.mjs'
import {hideGame} from '../../src/data/library/activity.mjs'
import {game as identity} from '../fixtures/records.mjs'

const press = (page,name) => page.handle({type:'ui',key:{name}})
const cancel = page => page.handle({type:'cancel'})

function menuFixture(services = {}, context = {}, open = () => assert.fail('unexpected launch')) {
  const rows = ['First','Second'].map((label,i) => ({
    label, key:label, game:{system:'gba', digest:(i ? 'b' : 'a').repeat(64)}
  }))
  const catalog = {entries:rows, views:{}}, remembered = []
  const settings = resolveSettingsV2()
  const report = {...settings, errors:[], choices:{user:{values:settings.requested, overrides:{}}}}
  const pane = {source:'kitty', protocol:'blocks', reason:'Graphics unavailable'}
  const pages = candidatePages({
    settingsMenu:options => candidateSettings({...options,
      create:() => ({command:() => report, close(){}})}),
    exists:() => false, peekCatalog:() => catalog, inspectCore:() => ({status:'ready'}),
    rows:() => ({rows, index:0, scroll:0}), tagFor:(_,row) => row.key,
    readPreview:({available}) => ({action:available ? 'Play' : 'Check setup'}),
    remember:(_,view,key) => { remembered.push(key); return catalog }, ...services
  })
  const nav = navigation({root:'/test', pages, context:() => ({pane,...context}), changed(){}, open})
  return {nav, pages, rows, pane, report, remembered}
}

function menuText(page) {
  const rendered = layout(page.model,{columns:64, rows:20})
  assert.ok(rendered.accepts)
  const text = rendered.plain.join(' ').replace(/\s+/g,' ')
  const forbidden = /check setup|reload settings|device|hardware|pane pixels|key releases|focus tracking|kitty|sixel|\bABI\b|\/private\//i
  assert.doesNotMatch(text, forbidden)
  assert.doesNotMatch(JSON.stringify(page.model), forbidden)
  assert.ok(page.model.items.every(item => !['setup','reload','device'].includes(item.id)))
  return text
}

for (const [columns, rows] of [[64,20],[80,24]]) {
  const size = {columns, rows}
  test('candidate Home text and no-color at '+columns+' × '+rows, async () => {
    const {nav} = menuFixture()
    const home = await nav.route({kind:'home'})
    const page = layout(home.model, size)
    const top = (rows - 12) / 2, left = (columns - 16) / 2
    const expected = Array(rows).fill('')
    expected[top] = ' '.repeat(left + 5) + 'Tames'
    expected[top + 1] = ' '.repeat(left - 4) + 'Games for your Terminal'
    expected[top + 4] = ' '.repeat(left) + '▸ Select console'
    expected[top + 6] = ' '.repeat(left + 2) + 'Settings'
    expected[top + 8] = ' '.repeat(left + 2) + 'Quit'
    expected[top + 11] = ' '.repeat(left - 14) + '↑ ↓ Move · Enter Open · / Search · Esc Quit'
    assert.deepEqual(page.plain, expected)
    assert.equal(screenText(layout({...home.model, color:false}, size), false), expected.join('\n'))
    assert.deepEqual(page.lines.slice(top, top + 2).map(row => row.map(run => run.tone)),
      [['brandT','brandRest'],['tagMain','tagGold']])
    const separators = page.lines[top + 11].filter(run => run.text === ' · ')
    assert.equal(separators.length, 3)
    assert.ok(separators.every(run => run.tone === 'muted'))
    assert.equal(press(home,'return').kind,'console')
    press(home,'down')
    assert.equal(press(home,'return').kind,'settings')
    press(home,'end')
    const last = layout(home.model, size)
    assert.equal(last.plain[last.selectedRow].trim(),'▸ Quit')
    assert.match(last.plain[top + 11],/Enter Quit/)
    assert.equal(press(home,'return').kind,'quit')
    assert.equal(cancel(home).kind,'quit')
    assert.equal(press(home,'/').kind,'search')
  })

  test('candidate Pause hints follow search and the selected action at '+columns+' × '+rows, () => {
    const {pages} = menuFixture()
    const pause = pages.pauseMenu({focus:inputFocus({owner:'pause'})})
    function hints(page) {
      const model = page.model
      return layout({...model, shortcuts:pages.shortcuts(page.screen, model)}, size)
        .plain.filter(Boolean).at(-1).trim()
    }
    assert.equal(hints(pause), 'Enter Select · / Search')
    press(pause,'/')
    assert.equal(pause.model.canDetach, false)
    assert.equal(hints(pause), '↑ ↓ Move · Enter Resume · Ctrl+U Clear · Esc Close search')
    pause.handle({type:'paste', text:'home'})
    assert.equal(hints(pause), 'Enter Save & return home · Ctrl+U Clear · Esc Close search')
    assert.equal(press(pause,'return').kind, 'return-home')
    press(pause,'/')
    pause.handle({type:'paste', text:'zz'})
    assert.equal(hints(pause), 'Esc Close search')
    assert.equal(press(pause,'return'), undefined)
    pause.handle({type:'ui', key:{name:'u', ctrl:true}})
    assert.equal(pause.model.field.before, '')
    assert.match(hints(pause), /Enter Resume .*Esc Close search/)
    assert.equal(cancel(pause).kind, 'paint')
    assert.equal(hints(pause), 'Enter Select · / Search')
    press(pause,'end')
    press(pause,'up')
    assert.equal(hints(pause), 'Enter Select · / Search')
    assert.equal(press(pause,'return').kind, 'restart')
    const unsaved = pages.pauseMenu({snapshots:false})
    press(unsaved,'down')
    assert.equal(hints(unsaved), 'Enter Select · / Search')
    assert.equal(press(unsaved,'return').owner, 'confirm')
  })

  test('candidate shortcuts keep the current action at '+columns+' × '+rows, async () => {
    const {nav, pages} = menuFixture({readPreview:() => ({action:'Resume'})})
    const games = await nav.route({kind:'library'})
    await games.ready
    const hints = model => layout({...model, shortcuts:pages.shortcuts('library', model)}, size)
      .plain.filter(Boolean).at(-1).trim()
    assert.equal(hints(games.model),'Enter Resume · A Add · Esc Back')
    await press(games,'end')
    assert.equal(hints(games.model),'↑ ↓ Move · Enter Add · A Add · Esc Back')
    const long = [{key:'Enter', label:'界'.repeat(25)}, {key:'Esc', label:'Clear'}]
    assert.equal(hints({...games.model, footer:long, shortFooter:long}),'Esc Clear')
    games.close()
  })
}

test('save hints distinguish opening a backup, reviewing a decision and committing it',async () => {
  const {pages} = menuFixture()
  const hint = (screen, item) => pages.shortcuts(screen,{items:[item]}).full[0]
  assert.deepEqual(hint('slots',{id:1,slot:{ref:{},damaged:true}}),{key:'Enter',label:'Recover'})
  assert.deepEqual(hint('slots',{id:4,slot:{incompatible:true}}),{key:'Enter',label:'Details'})
  const list = await restartFixture().slots()
  const item = list.model.items.find(row => row.id === 'preReset')
  assert.deepEqual(hint('slots',item),{key:'Enter',label:'Open'})
  const backup = chooseItem(list,'Before Start fresh')
  assert.deepEqual(hint(backup.screen,backup.model.items[0]),{key:'Enter',label:'Review'})
  const prompt = chooseItem(backup,'Restore')
  assert.deepEqual(hint(prompt.screen,prompt.model.items[0]),{key:'Enter',label:'Cancel'})
  assert.deepEqual(hint(prompt.screen,prompt.model.items[1]),{key:'Enter',label:'Restore'})
})

test('a narrow shortcut footer keeps Esc below the focused action when its label cannot fit', () => {
  const exit = {key:'Esc', label:'Close search'}
  const shortcuts = {full:[{key:'Enter', label:'Resume'}, exit], short:[exit]}
  const model = {title:'Paused', items:[{label:'Resume'}], color:false, shortcuts}
  for (const [columns, hint] of [[12,'Esc'], [17,'Esc'], [18,'Esc Close search']]) {
    const page = layout(model, {columns, rows:20})
    const footer = page.plain.findLastIndex(Boolean)
    assert.equal(page.plain[page.selectedRow].trim(), '▸ Resume')
    assert.ok(footer > page.selectedRow)
    assert.equal(page.plain[footer].trim(), hint)
  }
})

test('candidate Home centers only the pixel banner and keeps repair specific to catalog damage', async () => {
  const pane = {columns:209, rows:56, protocol:'kitty'}
  const {nav} = menuFixture({}, {pane})
  const home = await nav.route({kind:'home'})
  const {art, first} = layout(home.model, pane)
  assert.deepEqual(Object.keys(art), ['banner'])
  assert.equal(art.banner.x, Math.floor((pane.columns - art.banner.width) / 2))
  assert.ok(art.banner.y + art.banner.height < first)
  assert.equal(layout({...home.model,color:false}, pane).art, undefined)
  const fail = () => { throw Error('unavailable') }
  const older = menuFixture({exists:() => true, reconcileHome:fail}).nav
  assert.doesNotMatch(menuText(await older.route({kind:'home'})), /Repair library/)
  for (const code of ['EBUSY','EACCES']) {
    const busy = menuFixture({peekCatalog() { throw Object.assign(Error(), {code}) }}).nav
    const message = menuText(await busy.route({kind:'home'}))
    assert.match(message, /busy|permissions/)
    assert.doesNotMatch(message, /Repair library/)
    const search = await busy.route({kind:'search'})
    assert.equal(search.screen, 'home')
    assert.doesNotMatch(menuText(search), /Repair library/)
  }
})

test('candidate menus keep diagnostics out of all five surfaces and leave installed Settings intact', async () => {
  const {nav, pane, report} = menuFixture()
  const home = await nav.route({kind:'home'})
  const consoles = await nav.route(press(home,'return'),home)
  const games = await nav.route(press(consoles,'return'),consoles)
  await games.ready
  assert.match(menuText(home),/Select console/)
  assert.match(menuText(consoles),/Game Boy Advance/)
  assert.match(menuText(games),/First.*Play/)
  games.close()
  const settings = await nav.route({kind:'settings'},home)
  assert.match(menuText(settings),/Appearance.*Menu size.*Volume/)
  assert.equal((await chooseItem(settings,'Controls')).screen,'controls')
  await nav.dispose()

  const play = {pause:() => pauseMenu({title:'Game'}), preferences:() => report}
  const paused = menuFixture({}, {play}).nav
  const pause = await paused.route({kind:'pause'})
  assert.match(menuText(pause),/Resume/)
  press(pause,'end')
  const pausedSettings = await paused.route(press(pause,'return'),pause)
  menuText(pausedSettings)
  assert.equal(cancel(pausedSettings).kind,'pause')
  await paused.dispose()

  const installed = await settingsMenu({pane, preferences:{command:() => report}})
  assert.deepEqual(installed.model.items.slice(-2).map(item => item.id), ['setup','reload'])
})

function chooseItem(page, label) {
  const index = page.model.items.findIndex(item => item.label === label)
  assert.ok(index >= 0, label)
  press(page,'home')
  for (let i = 0; i < index; i++) press(page,'down')
  return press(page,'return')
}

function cancelSelected(page) {
  const screen = layout(page.model,{columns:64, rows:20})
  assert.ok(screen.accepts)
  assert.match(screen.plain[screen.selectedRow], /Cancel/)
  return menuText(page)
}

function restartFixture({backup = true, full = false, fail = false} = {}) {
  const calls = []
  const prior = {ref:{id:'prior'}, capturedAt:Date.UTC(2026,6,9,15,20)}
  const state = {status:'ready', stamp:'shown', revision:7, preReset:backup ? prior : null,
    automatic:{ref:{id:'current'}, capturedAt:prior.capturedAt + 2000},
    undo:{ref:{id:'undo'}, capturedAt:prior.capturedAt + 1000},
    slots:[1,2,3,4].map(number => full || number % 2
      ? {number,locked:true,ref:{id:String(number)},capturedAt:prior.capturedAt}
      : {number,locked:false,ref:null})}
  const play = {info:{snapshots:true}, slots(request) {
    if (request.action === 'read') return state
    calls.push(request)
    if (fail) return {status:'unavailable'}
    if (request.action === 'dismiss-reset') {
      state.preReset = null
      return {status:'committed'}
    }
    return {status:'completed'}
  }}
  const {nav,pages} = menuFixture({}, {play})
  const open = label => nav.route(chooseItem(pages.pauseMenu({}),label))
  return {calls, state, time:new Date(prior.capturedAt).toLocaleString().replace(/\s+/g,' '),
    restart:() => open('Restart…'), slots:() => open('Saves')}
}

test('installed Pause still opens three slots and Portable saves without a candidate receipt', async () => {
  const play = {info:{snapshots:true}, slots(request) {
    assert.deepEqual(request,{action:'read'})
    return {status:'ready',slots:[1,2,3].map(number => ({number,ref:null}))}
  }}
  const nav = navigation({context:() => ({play})})
  const page = await nav.route(chooseItem(pauseMenu({}),'Save slots'))
  assert.deepEqual(page.model.items.map(item => item.id),[1,2,3,'auto','portable'])
})

test('Pause confirms Start fresh with Cancel selected and keeps in-game saves', async () => {
  const {restart,calls,state} = restartFixture({backup:false})
  const prompt = await restart()
  assert.match(cancelSelected(prompt), /keeps your in-game saves.*Before Start fresh/)
  assert.equal((await press(prompt,'return')).kind,'pause')
  assert.deepEqual(calls,[])
  assert.equal((await chooseItem(await restart(),'Start fresh')).kind,'pause')
  assert.deepEqual(calls,[{action:'reset',confirmed:'reset',stamp:'shown',revision:7}])
  state.stamp = undefined
  assert.match(menuText(await restart()), /Could not verify/)
})

test('Start fresh dates the previous backup and copies it only after a second choice', async () => {
  const {restart,calls,time} = restartFixture()
  const options = await restart()
  assert.ok(cancelSelected(options).includes('replaces the backup from ' + time))
  assert.deepEqual(options.model.items.map(item => item.label),
    ['Cancel','Copy to Slot 2','Copy to Slot 4','Replace backup only'])
  const replace = chooseItem(await restart(),'Replace backup only')
  assert.match(cancelSelected(replace),/No copy will be kept/)
  await cancel(replace)
  assert.equal(press(options,'return').kind,'pause')
  const copy = chooseItem(await restart(),'Copy to Slot 2')
  assert.match(cancelSelected(copy), /Copy that backup to Slot 2/)
  const again = await press(copy,'return')
  assert.equal(cancel(again).kind,'pause')
  assert.deepEqual(calls,[])
  const confirm = chooseItem(await restart(),'Copy to Slot 4')
  assert.ok(cancelSelected(confirm).includes(time))
  assert.equal((await chooseItem(confirm,'Copy and start fresh')).kind,'pause')
  assert.deepEqual(calls,[{action:'reset',confirmed:'reset',copyTo:4,stamp:'shown',revision:7}])
})

test('four locked slots allow only cancellation or explicit backup replacement', async () => {
  const {restart,calls,time} = restartFixture({full:true})
  const prompt = await restart()
  const text = cancelSelected(prompt)
  assert.ok(text.includes(time))
  assert.match(text,/All four slots are locked.*Saves.*unlock/)
  assert.deepEqual(prompt.model.items.map(item => item.label),['Cancel','Replace backup only'])
  assert.equal((await cancel(prompt)).kind,'pause')
  assert.deepEqual(calls,[])
  await chooseItem(await restart(),'Replace backup only')
  assert.deepEqual(calls,[{action:'reset',confirmed:'reset',replaceBackup:true,stamp:'shown',revision:7}])
})

test('Before Start fresh dates and confirms Restore and Dismiss independently of Undo Load', async () => {
  for (const [label,action] of [['Restore','restore'],['Dismiss','dismiss-reset']]) {
    const {slots,calls,time} = restartFixture()
    const list = await slots()
    assert.match(menuText(list),/Undo Load.*Before Start fresh/)
    const backup = chooseItem(list,'Before Start fresh')
    assert.ok(menuText(backup).includes(time))
    const prompt = chooseItem(backup,label)
    assert.ok(cancelSelected(prompt).includes(time))
    const again = await press(prompt,'return')
    assert.equal(again.model.title,'Before Start fresh')
    assert.deepEqual(calls,[])
    const result = await chooseItem(chooseItem(again,label),label)
    assert.deepEqual(calls,[{action,confirmed:action,stamp:'shown',revision:7}])
    if (action === 'restore') assert.equal(result.kind,'pause')
    else {
      assert.match(menuText(result),/Undo Load/)
      assert.doesNotMatch(menuText(result),/Before Start fresh/)
    }
  }
})

test('a failed Restore keeps the backup and undo visible in Saves', async () => {
  const {slots} = restartFixture({fail:true})
  const backup = chooseItem(await slots(),'Before Start fresh')
  const result = await chooseItem(chooseItem(backup,'Restore'),'Restore')
  assert.match(menuText(result),/Previous progress kept.*Undo Load.*Before Start fresh/)
})

test('an unavailable emulator explains the fix without a diagnostic page, launch or selection write', async () => {
  for (const status of ['missing','incompatible']) {
    const report = {status, revision:'/private/build', abi:99}
    const {pages, nav, remembered} = menuFixture({
      inspectCore:() => report,
      resolve:request => ['auto','resume'].includes(request.kind)
        ? {screen:'setup', report, error:request.kind === 'resume'} : {screen:request.kind}
    })
    const automatic = await pages.openMenu({kind:'auto'})
    assert.match(menuText(automatic),new RegExp(status + '.*npm run core'))
    assert.equal(cancel(automatic).kind,'home')
    assert.equal((await pages.openMenu({kind:'resume'})).error,true)
    const games = await nav.route({kind:'search'})
    await games.ready
    assert.match(menuText(games),/Unavailable.*Enter Details/)
    assert.equal((await press(games,'return')).kind,'paint')
    assert.match(menuText(games),new RegExp(status + '.*npm run core'))
    assert.deepEqual(remembered,[])
    assert.equal(games.owner,'field')
    await press(games,'down')
    await games.ready
    assert.equal(games.model.warning,undefined)
    await cancel(games)
    assert.equal((await press(games,'a')).kind,'add')
    games.close()
    const stale = await nav.route({kind:'setup'},games)
    assert.equal(cancel(stale).kind,'library')
    assert.match(menuText(stale),/npm run core/)
    assert.match(menuText(await nav.route({kind:'retry-setup'})),/npm run core/)
  }
})

test('catalog damage offers repair while a failed older save check still allows healthy games', async () => {
  const fail = () => { throw Error('/private/catalog') }
  const broken = menuFixture({peekCatalog() { throw Object.assign(Error(), {code:'ECATALOG'}) },
    repairLibrary:fail}).nav
  const home = await broken.route({kind:'home'})
  press(home,'down')
  assert.match(menuText(home),/Cannot read the library.*▸ Repair library.*Enter Review/)
  assert.equal(press(home,'return').kind,'repair')
  const repair = await broken.route({kind:'library'})
  assert.equal(press(repair,'return').kind,'home')
  press(repair,'down')
  const failed = await broken.route(press(repair,'return'),repair)
  assert.match(menuText(failed),/Keep the originals.*permissions/)
  const {pages} = menuFixture({resolve:() => ({screen:'repair', error:true}),
    repairLibrary:() => { throw Object.assign(Error(),{code:'EBUSY'}) }})
  assert.match(menuText(await pages.repairFromMenu()),/library is busy.*retry/)
  assert.equal((await pages.openMenu({kind:'resume'})).error,true)

  const launches = []
  const {nav, rows} = menuFixture({exists:() => true, reconcileHome:fail}, {}, request => {
    launches.push(request.id)
    return launches.length === 1 ? {screen:'recovery', entry:rows[0], report:recoveryFailure('busy')}
      : {runner:true}
  })
  const games = await nav.route({kind:'library'})
  await games.ready
  assert.match(menuText(games),/older saves.*reopen the library/)
  const busy = await nav.route(await press(games,'return'),games)
  games.close()
  assert.match(menuText(busy),/Another session.*Detach it first.*Retry/)
  const again = await nav.route(await cancel(busy),busy)
  await press(again,'down')
  await again.ready
  assert.ok((await nav.route(await press(again,'return'),again)).runner)
  assert.deepEqual(launches,rows.map(row => 'gba:' + row.game.digest))
  again.close()
  await nav.dispose()
})

test('candidate launch problems preserve settings choices, recovery safeguards and return routes', async () => {
  const {nav,report} = menuFixture({settingsMenu:() => { throw Error('/private/preferences') }})
  const problem = await nav.route({kind:'settings'})
  assert.match(menuText(problem),/Cannot open settings.*permissions/)
  assert.equal(cancel(problem).kind,'home')
  const choice = await nav.initial({kind:'resume'}, {screen:'settings-choice', settings:{...report,
    errors:[{scope:'user',field:'volume',code:'invalid'}], lastGood:['user'], defaults:report.actual.bindings}})
  assert.match(menuText(choice),/volume invalid.*temporary.*Use last good settings.*Use safe defaults/)
  assert.equal(press(choice,'return').kind,'home')
  const launch = await nav.initial({kind:'play'}, {screen:'setup',error:true,report:{status:'incompatible'}})
  assert.match(menuText(launch),/incompatible.*npm run core/)
  assert.equal(cancel(launch).kind,'library')
  const picture = await nav.initial({kind:'play'}, {screen:'setup',error:true,message:'/private/display'})
  assert.match(menuText(picture),/first picture.*terminal size/)
  const missing = await nav.recovery(undefined,recoveryFailure('setup'))
  assert.match(menuText(missing),/unavailable.*npm run core/)
  const incompatible = await nav.recovery(undefined,recoveryFailure('incompatible'))
  assert.match(menuText(incompatible),/version of Tames that created it/)
  assert.equal((await cancel(incompatible)).kind,'home')

  const {nav:live, pages} = menuFixture({}, {runner:{request:() => assert.fail('unexpected recovery command')}})
  for (const reason of ['save-failed','uncertain']) {
    const recovery = await live.recovery(undefined,recoveryFailure(reason,{operation:'save',durability:'none'}),true)
    assert.match(menuText(recovery),/No verified save exists.*free space.*retry/)
    assert.equal(recovery.handle({type:'cancel'}),undefined)
    const {full} = pages.shortcuts(recovery.screen, recovery.model)
    assert.deepEqual(full, [{key:'Enter', label:'Retry'}])
    assert.deepEqual(recovery.model.items.map(item => item.id), reason === 'save-failed'
      ? ['retry','copy','resume-1x','confirm-exit'] : ['retry','copy','confirm-exit'])
  }
  await live.dispose()
})

test('Home and Console leave repair and launch to the selected route',async () => {
  const calls = []
  let damaged = true
  const row = {label:'Test',game:identity,key:'test'}
  const catalog = {views:{}, entries:[row]}
  const pages = libraryActions({
    resolve:async request => ({screen:request.kind}), exists:()=>false,
    inspectCore:async () => ({status:'missing'}),
    peekCatalog() { if (damaged) throw Error('bad catalog'); return catalog },
    repairLibrary(root) { calls.push(['repair',root]); damaged = false },
    rows:()=>({rows:[row], index:0, scroll:0}),
    tagFor:()=>1, readPreview:async ({row}) => { calls.push(['read',row.key]); return {action:'Play'} },
    remember:async () => catalog
  })
  const nav = navigation({root:'/test', pages, context:()=>({}), changed(){},
    open:async request => { calls.push(['launch',request.id]); return {runner:true} }})
  const home = await nav.route({kind:'home'})
  press(home,'down')
  const repair = await nav.route(press(home,'return'),home)
  assert.equal(repair.screen,'repair')
  assert.equal(press(repair,'return').kind,'home')
  press(repair,'down')
  assert.deepEqual(calls,[])
  const repaired = await nav.route(press(repair,'return'),repair)
  const consoles = await nav.route(press(repaired,'return'),repaired)
  assert.equal(consoles.model.items[0].action,'1 game')
  assert.deepEqual(calls,[['repair','/test']])
  const games = await nav.route(press(consoles,'return'),consoles)
  await games.ready
  await games.handle({type:'ui',key:{name:'return'},repeated:true})
  assert.deepEqual(calls,[['repair','/test'],['read','test']])
  const play = await press(games,'return')
  await nav.route(play,games)
  games.close()
  assert.deepEqual(calls.at(-1),['launch',identity.system+':'+identity.digest])
  assert.equal(calls.length,3)
})

test('Add inspects only submitted paths and imports the reviewed folder once',async () => {
  const calls = []
  const pages = libraryActions({
    list:() => [{id:'choose',label:'Add this folder',path:'/test/games'}],
    inspect(path) { calls.push(path); if (path==='/test/games') return 'folder' },
    previewSelection(path,input,root,options) {
      calls.push({path,root,...options})
      return {input,items:[{path:path+'/one.gba',status:'new'}],
        counts:{new:1,unsupported:0,duplicate:0,skipped:0},
        confirm() { calls.push('confirm'); return {status:'added',count:1} },
        cancel() { calls.push('cancel') }}
    }
  })
  const nav = navigation({root:'/test',pages,context:()=>({})})
  const page = await nav.route({kind:'add',value:'/test/missing'})
  assert.equal(page.pathField,true)
  assert.deepEqual(calls,[])
  await press(page,'return')
  assert.match(page.model.warning,/not found/)
  assert.deepEqual(calls,['/test/missing'])
  const add = await nav.route({kind:'add',value:'/test/games'})
  assert.equal((await press(add,'return')).kind,'paint')
  assert.match(add.model.warning,/Actions.*Review folder/)
  assert.equal(add.value,'/test/games')
  press(add,'tab')
  press(add,'end')
  assert.equal(add.model.items[add.model.selected].label,'Review folder')
  const folder = await nav.route(press(add,'return'),add)
  assert.deepEqual(calls,['/test/missing','/test/games'])
  const review = await press(folder,'return')
  assert.equal(review.screen,'import')
  press(review,'end')
  assert.equal(press(review,'return'),undefined)
  assert.deepEqual(calls,['/test/missing','/test/games',{path:'/test/games',root:'/test',system:'gba',copy:true}])
  press(review,'up')
  const confirmed = press(review,'return')
  assert.equal(press(review,'return'),confirmed)
  assert.equal((await confirmed).added,1)
  assert.deepEqual(calls.slice(3),['confirm'])
})

test('Picker dispatches the selected file once and inactive path commands do no work',async () => {
  const calls = []
  const pages = libraryActions({list:()=>['left','right'].map(label=>({label,id:'choose',path:'/'+label+'.gba'}))})
  const nav = navigation({pages,context:()=>({}),open:async request=>{
    calls.push(request.path)
    return {runner:true}
  }})
  const picker = await nav.route({kind:'open'})
  const field = pathField({initial:'value',parse:value=>calls.push(value),submit:()=>calls.push('submit')})
  for (const page of [picker,field]) {
    await page.handle({type:'ui',key:{name:'return',ctrl:true}})
    await page.handle({type:'ui',key:{name:'return'},repeated:true})
  }
  press(picker,'down')
  assert.deepEqual(calls,[])
  const open = press(picker,'return')
  assert.equal(press(picker,'return'),undefined)
  assert.equal((await open).runner,true)
  assert.deepEqual(calls,['/right.gba'])
})

test('Home and empty Library remain navigable without a build or writing anything',async t => {
  const f = storageFixture(t)
  const options = {root:f.dir,inspect:async()=>({status:'missing'}),
    reconcile:()=>assert.fail('must not migrate')}
  for (const args of [[],['--menu']]) {
    const page = await openMenu(parseCommand(args),options)
    assert.equal(page.screen,'home')
    assert.equal(page.model.subtitle,'Games for your Terminal')
    assert.deepEqual(page.model.items.map(item=>item.label),['Select console','Settings','Quit'])
    assert.deepEqual(press(page,'/'),{kind:'search',view:'library'})
    assert.equal(press(page,'return').kind,'console')
    press(page,'down')
    assert.equal(press(page,'return').kind,'settings')
    press(page,'end')
    assert.equal(press(page,'return').kind,'quit')
    assert.equal(cancel(page).kind,'quit')
  }
  const list = await openMenu(parseCommand(['library']),options)
  assert.equal(list.screen,'library')
  assert.deepEqual(list.catalog.entries,[])
  const failed = await openMenu(parseCommand(['--resume']),options)
  assert.equal(failed.error,true)
  assert.match(failed.message,/npm run core/)
  assert.deepEqual(f.snapshot(),[])
  await updateCatalog(f.dir,data=>{data.entries.push(libraryEntry(identity,'/a.gba',1))})
  const before = f.snapshot()
  assert.deepEqual((await openMenu({kind:'home'},options)).model.items.map(item=>item.id),['console','settings','quit'])
  assert.equal((await openMenu({kind:'library'},options)).catalog.entries.length,1)
  assert.deepEqual(f.snapshot(),before)
  await hideGame(f.dir,identity)
  assert.deepEqual((await openMenu({kind:'home'},options)).model.items.map(item=>item.id),['console','settings','quit'])
})

test('Check setup uses the live terminal and device readings, displays fixes and returns to its caller',async t => {
  const f = storageFixture(t), calls = []
  const pane = {pixels:{width:1672,height:896},audio:{status:'no-output'},releases:'unsupported',
    graphics:'kitty',focus:'supported'}
  const page = await checkSetup({root:f.dir,pane,back:'recovery',probes:{run:async (command,args) => {
    calls.push([command,args.at(-1)])
    return {status:'ok',output:JSON.stringify(args.at(-1) === 'gba' ? candidateBuild : gbBuild)}
  }}})
  assert.deepEqual(calls,expectedSystems.map(system => [process.execPath,system]))
  for (const id of expectedSystems) assert.equal(page.report.builds[id].status,'ready')
  assert.equal(page.report.audio.status,'no-output')
  assert.equal(page.report.focus.status,'supported')
  assert.equal(page.model.items[3].action,'1672 × 896')
  press(page,'end')
  const text = layout(page.model,{columns:64,rows:20}).plain.join(' ').replace(/\s+/g,' ')
  assert.match(text,/Choose an output device in your system settings and retry sound\./)
  press(page,'up')
  assert.match(page.model.description,/repeat controls/)
  assert.equal(press(page,'return').kind,'retry-setup')
  assert.equal(cancel(page).kind,'recovery')
  assert.equal(cancel(repairMenu('recovery')).kind,'recovery')
  assert.deepEqual(f.snapshot(),[])
})

test('the wide menu uses local banner, handheld and traveler artwork without a duplicate arrow',async t => {
  const f = storageFixture(t)
  const pane = {columns:209,rows:56,protocol:'kitty',pixels:{width:1672,height:896}}
  const page = await openMenu({kind:'home'},{root:f.dir,pane,inspect:async()=>({status:'missing'})})
  const first = layout(page.model,pane)
  assert.match(first.plain[first.selectedRow],/Select console/)
  assert.doesNotMatch(first.plain[first.selectedRow],/▸/)
  assert.ok(new Set(homeArt.handheld.pixels).size>150)
  for (const [id,area] of Object.entries(first.art)) {
    const {left,top,width,height} = imageBox(homeArt[id],area,pane)
    assert.ok(left>=0 && top>=0 && left+width<=pane.columns && top+height<=pane.rows)
  }
  press(page,'down')
  const next = layout(page.model,pane)
  assert.ok(next.art.traveler.y > first.art.traveler.y)
  assert.equal(next.art.traveler.y+1,next.selectedRow)
  const small = layout(page.model,{columns:80,rows:24})
  assert.equal(small.art,undefined)
  assert.match(small.plain.join(' '),/Games for your Terminal.*▸ Settings/)
})

import {pauseMenu} from '../../src/ui/screens/pause.mjs'
import {overlay} from '../../src/ui/feedback.mjs'
import {resolveSettings,resolveSettingsV2} from '../../src/data/settings.mjs'

test('all UI modules reach only UI, pure contracts and OpenTUI', () => {
  // Parse the imports without executing services. Traverse re-exports and
  // otherwise unreachable pages too, including the diagnostic preview.
  const root = new URL('../../src/',import.meta.url)
  const script = `
    import {SourceTextModule} from 'node:vm'
    import {readFileSync,readdirSync} from 'node:fs'
    const root = process.argv[1], seen = new Set()
    function visit(url) {
      if (seen.has(url.href)) return
      if (![root+'ui/',root+'contracts/'].some(prefix=>url.href.startsWith(prefix)))
        throw Error('UI service dependency '+url.href)
      seen.add(url.href)
      const text = readFileSync(url,'utf8')
      if (/\\b(?:import\\s*\\(|require\\s*\\(|new\\s+Worker\\b)/.test(text))
        throw Error('Dynamic UI service entry '+url.href)
      for (const {specifier} of new SourceTextModule(text).moduleRequests) {
        if (specifier==='@opentui/core') continue
        if (!specifier.startsWith('.')) throw Error('External UI dependency '+specifier)
        visit(new URL(specifier,url))
      }
    }
    const ui = new URL('ui/',root)
    for (const path of readdirSync(ui,{recursive:true}))
      if (path.endsWith('.mjs')) visit(new URL(path,ui))
    process.stdout.write(JSON.stringify([...seen].map(url=>url.slice(root.length))))
  `
  const seen = JSON.parse(execFileSync(process.execPath,
    ['--experimental-vm-modules','--input-type=module','-e',script,root.href], {encoding:'utf8'}))
  for (const path of ['ui/navigation.mjs','ui/screens/preview.mjs','ui/screens/play.mjs','contracts/bindings.mjs'])
    assert.ok(seen.includes(path),path)
})

test('settings and setup use supplied reports and distinguish untested audio from no output',async () => {
  const settings = resolveSettings()
  const pane = {source:'kitty',protocol:'blocks',audio:{status:'untested'}}
  const calls = []
  const page = await settingsMenu({pane,
    preferences:{command(command) {
      calls.push(command.op)
      return {...settings,choices:{user:{values:settings.requested}},errors:[]}
    }},
    preview(report,terminal) {
      calls.push('preview')
      assert.equal(terminal,pane)
      return previewSettings(report,terminal)
    }
  })
  assert.equal(page.preview.actual.muted,false)
  assert.equal(page.preview.reasons.muted,undefined)
  assert.deepEqual(calls,['read','preview'])
  assert.equal(cancel(page).kind,'home')
  const muted = previewSettings(settings,{...pane,audio:{status:'no-output'}})
  assert.equal(muted.actual.muted,true)
  assert.match(muted.reasons.muted,/unavailable/)
  const report = Object.fromEntries(['build','storage','graphics','pixels','focus','releases','audio']
    .map(key=>[key,{status:'available'}]))
  const setup = await checkSetup({pane, diagnose({liveAudio,terminal}) {
    assert.equal(terminal,pane)
    assert.equal(liveAudio,undefined)
    return report
  }})
  assert.equal(setup.report.audio.status,'available')
  assert.equal(press(setup,'return').kind,'retry-setup')
})

test('candidate recovery confirms the exact dated choice and retries only its publication', async () => {
  const calls = []
  const choices = ['a','b'].map((c,i) => ({ref:{id:c.repeat(32), hash:c.repeat(64)},
    fingerprint:c.repeat(64), capturedAt:Date.UTC(2026,5,20-i), frameNumber:42-i,
    activeMs:700-i, revision:3, tag:'private-' + i}))
  let pending = false, retries = 0
  const owner = {
    inspect:() => ({report:recoveryFailure('conflict'), choices, pending}),
    async restore(request) {
      calls.push(request)
      pending = true
      return {outcome:'uncertain'}
    },
    async retry() {
      calls.push('retry')
      return ++retries === 1 ? {outcome:'uncertain'} :
        {outcome:'completed', ref:choices[1].ref, backup:'/backup'}
    }
  }
  let page = candidateRecoveryMenu({entry:{game:identity}, owner, close:() => calls.push('close'),
    pathField:options => pathField({...options, parse:pastedPath})})
  assert.equal(page.model.items[page.model.selected].id, 'cancel')
  const text = menuText(page)
  for (const choice of choices) {
    assert.ok(text.includes(new Date(choice.capturedAt).toLocaleString().replace(/\s+/g,' ')))
    assert.ok(text.includes('Frame ' + choice.frameNumber))
    assert.ok(!JSON.stringify(page.model).includes(choice.tag))
  }
  async function chooseOlder() {
    press(page,'down')
    press(page,'down')
    const field = press(page,'return')
    assert.equal(field.owner,'field')
    assert.equal((await press(field,'return')).kind,'paint')
    await field.handle({type:'paste',text:'/backup'})
    const prompt = await press(field,'return')
    assert.match(menuText(prompt),/Frame 41.*\/backup.*automatic position/)
    assert.equal(prompt.model.items[prompt.model.selected].id,'cancel')
    return prompt
  }
  page = await press(await chooseOlder(),'return')
  assert.deepEqual(calls,[])
  const prompt = await chooseOlder()
  assert.deepEqual(calls,[])
  press(prompt,'down')
  const first = press(prompt,'return')
  assert.equal(press(prompt,'return'),first)
  page = await first
  assert.deepEqual(calls,[{choice:choices[1], destination:'/backup', confirmed:'restore-earlier'}])
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(page.model.items.map(row => row.id),['cancel','retry'])
    assert.equal(page.model.selected,0)
    press(page,'down')
    page = await press(page,'return')
  }
  assert.equal(page.recovered,true)
  assert.deepEqual(page.ref,choices[1].ref)
  assert.equal(page.backup,'/backup')
  assert.deepEqual(calls.slice(1),['retry','retry','close'])
})

test('candidate recovery only inspects or copies untrusted saves and releases the existing lock', async t => {
  const f = storageFixture(t)
  const root = fs.realpathSync(f.dir)
  fs.chmodSync(root,0o700)
  const rom = testRom(), path = join(f.root,'fixture.gba')
  fs.writeFileSync(path,rom)
  const game = identifyGba(rom)
  const options = {root, entry:{game,path}, systems:registry, run:assert.fail, present:assert.fail}
  await assert.rejects(candidateRecovery(options),/Storage preparation required/)
  assert.deepEqual(f.snapshot(),[])
  const lease = await openCurrentWriter(root)
  try {
    const [lock] = lease.claim({games:[game]}).sessions.values()
    fs.writeFileSync(join(lock.dir,'game.json'),'damaged',{mode:0o600})
  } finally { lease.close() }
  const before = f.snapshot()
  const page = await candidateRecovery(options)
  t.after(() => page.close())
  await assert.rejects(candidateRecovery(options),{code:'EBUSY'})
  assert.deepEqual(page.model.items.map(row => row.id),['cancel','inspect','copy'])
  press(page,'down')
  const info = press(page,'return')
  assert.match(menuText(info),/Game gba/)
  const copy = cancel(info)
  press(copy,'end')
  const field = press(copy,'return')
  const destination = join(f.root,'copy')
  await field.handle({type:'paste',text:destination})
  const done = await press(field,'return')
  assert.match(done.model.warning,/Playability is unverified/)
  assert.equal(fs.readFileSync(join(destination,'game','game.json'),'utf8'),'damaged')
  assert.equal((await cancel(done)).kind,'library')
  await page.close()
  rom[30000] ^= 1
  fs.writeFileSync(path,rom)
  const again = await candidateRecovery(options)
  assert.match(again.model.description,/another game/)
  assert.deepEqual(again.model.items.map(row => row.id),['cancel','inspect','copy'])
  assert.equal((await press(again,'return')).kind,'library')
  assert.deepEqual(f.snapshot(),before)
})

test('an offline recovery trial gets a separate confirmation and closes its owner once',async () => {
  const calls = []
  const entry = {game:identity,path:'/fixture/one.gba'}
  const page = await recoveryMenu({entry,open:()=>({
    ready:{report:{reason:'missing-checkpoint',explanation:'Missing.',actions:[]},
      indexes:['missing','verified'],cartridge:{eligible:true,size:64,clock:'none',type:'test',capturedAt:0}},
    request(action,data) {
      calls.push([action,data])
      if (action==='trial') return {verified:true,explanation:'Trial succeeded.'}
      if (action==='adopt') return {outcome:'completed',ref:'verified'}
    },
    close() { calls.push(['close']) }
  })})
  assert.deepEqual(page.model.items.map(item=>item.id),['trial','inspect','copy','cancel'])
  press(page,'down')
  const inspect = await press(page,'return')
  assert.match(inspect.model.description,/Index missing/)
  const trial = await press(cancel(inspect),'return')
  trial.handle({type:'paste',text:'/backup'})
  assert.deepEqual(calls,[])
  const decision = await press(trial,'return')
  assert.equal(decision.model.items[decision.model.selected].id,'cancel')
  assert.deepEqual(calls,[['trial',{destination:'/backup'}]])
  press(decision,'down')
  const result = await press(decision,'return')
  assert.equal(result.kind,'retry')
  assert.equal(result.ref,'verified')
  await page.close()
  assert.deepEqual(calls.slice(1),[['adopt',{confirmed:'adopt'}],['close']])
})

test('only a fresh fixed shortcut can detach a saveable game during a stalled redraw or at 11 × 4', async () => {
  for (const tiny of [false,true]) for (const modifier of ['ctrl','super']) {
    const status = {reasons:tiny ? ['tiny','wake'] : [],paused:tiny,speed:1}
    const pending = Promise.withResolvers()
    const requests = []
    const game = {first:{status,audio:{},picture:{}},settings:resolveSettings({game:{bindings:{detach:'q'}}}),
      delivery:{pull:() => pending.promise},
      runner:{ready:{info:{snapshots:true}},now:()=>0,async request(type,data) {
        requests.push(data.action)
        return {status,audio:{},sequence:1,result:'detach'}
      }}}
    const session = playSession(game,{pane:{source:'kitty'}})
    session.focus.presented(session.focus.status().epoch)
    const send = (name,eventType='press') => session.input({type:'key', key:{name,eventType,[modifier]:name==='d'}})
    if (tiny) session.focus.route({type:'resize',columns:11,rows:4},0)
    else session.focus.beginPaint()
    const stalled = session.draw()
    await send('q')
    await send('z')
    await send('d','repeat')
    assert.deepEqual(requests,[])
    assert.equal((await send('d')).kind,'detach')
    await send('d','release')
    await send('d')
    pending.resolve({submitted:false})
    await stalled
    assert.deepEqual(requests,['detach'])
  }
})

test('hidden search, failure, confirmation, blur and snapshot-free play block emergency exit', () => {
  for (const blocked of ['field','capture','confirm','menu','failure','blur','snapshot-free']) {
    const focus = inputFocus({resolve:()=>'detach',emergencyDetach:blocked!=='snapshot-free'})
    if (blocked==='failure') focus.failure(true)
    else if (blocked==='blur') focus.route({type:'focus',focused:false},0)
    else if (blocked!=='snapshot-free') focus.show(blocked)
    focus.route({type:'resize',columns:11,rows:4},0)
    assert.equal(focus.route({type:'key',key:{name:'d',ctrl:true}},1),undefined,blocked)
  }
})

test('a game without checkpoints must show the loss prompt before Ctrl+D can leave', async () => {
  const requests=[]
  const game={first:{status:{reasons:[],speed:1},audio:{},picture:{}},settings:resolveSettings({}),
    delivery:{invalidate() {}},
    runner:{ready:{info:{snapshots:false}},now:()=>0,async request(type,data) {
      requests.push([type,data])
      return {status:{reasons:['menu'],paused:true,speed:1},audio:{},sequence:1}
    }}}
  const session=playSession(game,{pane:{source:'kitty'}})
  const {focus}=session
  const key=(name,ctrl=false,eventType='press')=>({type:'key',key:{name,ctrl,eventType}})
  assert.equal(await session.input(key('d',true)),undefined)
  await session.input(key('d',true,'release'))
  assert.deepEqual(requests,[])
  focus.presented(focus.status().epoch)
  const prompt=await session.input(key('d',true))
  assert.equal(prompt.owner,'confirm')
  assert.equal(prompt.model.items[prompt.model.selected].id,'cancel')
  assert.deepEqual(requests,[['event',{type:'menu'}]])
  focus.show('confirm')
  assert.equal(focus.route(key('return'),1),undefined)
  focus.presented(focus.status().epoch)
  assert.equal(focus.route(key('return',false,'repeat'),2),undefined)
  focus.route(key('return',false,'release'),3)
  prompt.handle(focus.route(key('down'),4))
  assert.deepEqual(await prompt.handle(focus.route(key('return'),5)),{kind:'leave'})
})

test('a remapped detach chord changes help and wake input, with Ctrl+D and Cmd+D still available',async()=>{
  const status={reasons:['wake'],paused:true,speed:1}
  const settings=resolveSettings({game:{bindings:{detach:'shift+x',a:'d'}}})
  const game={first:{status,audio:{},picture:{}},settings,
    runner:{ready:{info:{snapshots:true}},now:()=>0,async request(type,data) {
      assert.equal(data.action,'detach')
      return {status,audio:{},sequence:1,result:'detach'}
    }}}
  for (const key of [{name:'x',shift:true},{name:'d',ctrl:true},{name:'d',meta:true}]) {
    const session=playSession(game,{pane:{source:'kitty'}})
    session.focus.presented(session.focus.status().epoch)
    assert.match(session.picture().label,/Shift\+X \/ Ctrl\+D Detach/)
    assert.equal((await session.input({type:'key',key})).kind,'detach')
  }
})

test('hidden feedback uses a bounded sprite and never needs an extra row',()=>{
  const original=new Uint32Array(240*160).fill(0xffabcdef)
  const frame={width:240,height:160,pixels:original.slice()}
  overlay(frame,'Muted')
  assert.notDeepEqual(frame.pixels,original)
  assert.deepEqual(frame.pixels.slice(11*240),original.slice(11*240))
  assert.ok(frame.pixels.includes(0xffffbf6b))
  const menu=pauseMenu({title:'Homebrew',legacy:true})
  assert.equal(menu.handle({type:'ui',key:{name:'return'}}).kind,'resume')
  menu.handle({type:'ui',key:{name:'end'}})
  assert.match(layout(menu.model,{columns:80,rows:24}).plain.join(' '),/key repeat/)
})
