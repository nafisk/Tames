import {chord, menuAction, menuCommand} from '../controls/bindings.mjs'
import {actionMenu, listSelection, menu} from '../menu.mjs'
import {textField} from '../field.mjs'

// The typed path takes precedence. Only deliberately entering a folder
// lists it and only Preview reads game contents for a staged import.
export function picker(mode,options={}) {
  const {cwd, value='', launch, back='home', onLocate, list, parent, parse, review} = options
  const adding = mode==='add'
  if (!['open','add','locate'].includes(mode)) throw Error('Unknown picker mode.')
  let directory = cwd, field = textField(value), listing, warning = options.warning, busy
  function browse(path) {
    let items
    try { items=list(path,adding); directory=path }
    catch {
      warning='Cannot list this folder. Enter a readable path.'
      if (listing) return
      items=directory===parent(directory)?[]:[{id:'folder',label:'..',path:parent(directory)}]
    }
    listing=menu(mode,{title:adding?'Add games':mode==='locate'?'Locate game':'Open game',
      items,subtitle:directory,hint:'↑ ↓ Browse    Enter '+(adding?'Preview':'Choose')+'    Ctrl+U Clear    Esc Back',
      shortHint:'Enter Choose   Esc Back'},{select:item=>item})
  }
  browse(directory)
  function problem(message) {
    warning=message
    return {kind:'paint'}
  }
  async function choose(item) {
    if (!field.value && !item) return problem('Enter a file path.')
    let path
    try { path=field.value ? parse(field.value,directory) : item.path }
    catch { return problem('Enter a path with matching quotes.') }
    if (!field.value && item.id==='folder') {
      warning=undefined
      browse(path)
      return {kind:'paint'}
    }
    // The paste parser treats a quoted path literally, including Finder
    // escapes and trailing spaces. Keep that form for Retry and Edit path.
    if (!field.value) field=textField('"'+path+'"')
    try {
      if (adding) return review(path,field.value)
      if (mode==='locate') return await onLocate(path)
      const result = await launch({kind:'open',path,flags:options.flags ?? {}})
      if (result.screen==='open') return problem(result.message)
      return result
    } catch {
      return problem(adding?'Check the file or folder and library, then retry.':
        'Choose a readable, uncompressed .gba file up to 32 MiB.')
    }
  }
  function handle(command) {
    if (busy || !command) return
    if (command.type==='search') return field.edit('Enter path',()=>{ warning=undefined })
    if (command.type==='cancel') return {kind:back}
    if (command.type==='ui' && !command.key.ctrl && !command.key.meta) {
      const {name}=command.key
      if (name==='return' && !command.repeated) {
        busy=choose(listing.handle(command)).finally(()=>{busy=undefined})
        return busy
      }
      if (['up','down','pageup','pagedown'].includes(name)) {
        field=textField()
        warning=undefined
        return listing.handle(command)
      }
    }
    const edited=field.handle(command)
    if (edited===undefined) return
    warning=edited?undefined:'Enter one path without control characters.'
    return {kind:'paint'}
  }
  return {screen:mode,owner:'field',handle,painted:result=>listing.painted(result),
    get value(){return field.value},
    get model(){
      const page=listing.model
      return {...page,warning,field:field.cursor,editable:!busy,
        ...(field.value && {items:[{label:adding?'Preview this path':mode==='locate'?'Check this game':'Open this game'}],
          selected:0,top:0})}
    }}
}

// The single-file prompt never starts the directory browser. Find games
// requests just one destination and returns the chosen file to this field.
export function pathPicker({browser,extensions,system,consoleName,review,changed,
  value='',warning,back='library'}) {
  const paint = {kind:'paint'}
  const directory = browser.directory
  let field = textField(value), choices, pending, closed = false, span = 24
  function cancel() {
    pending?.abort()
    browser.cancel()
    pending = undefined
  }
  function begin(job) {
    const controller = pending = new AbortController()
    warning = undefined
    choices = undefined
    const work = job(controller.signal).catch(() => ({
      kind:'error',message:'Could not check this file. Check the path and try again.'
    })).then(next => {
      if (pending !== controller) { next?.close?.(); return }
      pending = undefined
      if (next?.kind === 'error' || next?.kind === 'edit') {
        warning = next.message ?? next.warning
        next = paint
      }
      changed?.(page,next)
      return next
    })
    return changed ? paint : work
  }
  function check() {
    const input = field.value
    const result = browser.filePath(input)
    if (result.kind === 'error') { warning = result.message; return paint }
    return begin(async signal => review({path:result.path,system,directory,input,signal,folder:false}))
  }
  async function find(place,signal) {
    const result = await browser.inspect(place.path)
    signal.throwIfAborted()
    if (result.kind === 'error')
      return {kind:'error',message:'Cannot open '+place.name+'. Enter a game path or try another folder.'}
    const items = result.entries.filter(entry => !entry.directory)
      .map(({name}) => ({id:'game',label:name,libraryTitle:true}))
    if (!items.length) return {kind:'error',message:'No matching files here. Enter a game path or try another folder.'}
    choices = menu('add', {title:'Find games',subtitle:browser.display(result.directory),pathSubtitle:true,
      items,footer:[menuAction('move','Move'),menuAction('select','Check'),menuAction('back','Back')]},
      {select:item => {
        field = textField(browser.fileInput(result.directory,item.label))
        return check()
      }})
    return paint
  }
  function actions() {
    const folders = browser.gameFolders
    const items = folders.map(place => ({id:'find',label:'Find games · '+place.name}))
    items.push({id:'folder',label:'Review folder'})
    choices = menu('add',{title:'Actions',items,footer:[menuAction('select','Open'),menuAction('back','Back')]},
      {select:(item,index) => item.id === 'folder' ? {kind:'edit',system,restore:{listing:true}}
        : begin(signal => find(folders[index],signal))})
    return paint
  }
  function handle(command) {
    if (!command || closed) return
    if (command.type === 'cancel') {
      if (pending) cancel()
      else if (choices) choices = undefined
      else return {kind:back,system}
      return paint
    }
    if (choices) return choices.handle(command)
    if (command.type === 'search' && !pending && !command.repeated)
      return field.edit('Enter path',() => { warning = undefined })
    const action = command.type === 'actions' ? 'actions'
      : command.type === 'ui' && menuCommand(['select','actions'],chord(command.key))
    if (action) {
      if (pending || command.repeated) return
      return action === 'select' ? check() : actions()
    }
    if (command.type === 'paste') field = textField()
    const edited = command.type === 'paste' || command.type === 'text'
      ? field.insert(command.text.replace(/(?:\r\n?|\n)$/, '')) : field.handle(command)
    if (edited === undefined) return
    cancel()
    warning = edited ? undefined : 'Enter one path without control characters.'
    return paint
  }
  const page = {screen:'add',system,handle,
    get pathField() { return !choices && !closed },
    close() { closed = true; cancel(); browser.close() },
    painted(view) {
      if (view.count) span = Math.max(24,view.count)
      choices?.painted(view)
    },
    get owner() { return choices ? 'menu' : 'field' },
    get value() { return field.value },
    get model() {
      if (choices) {
        const model = choices.model
        const itemOffset = Math.max(0,model.selected-span)
        return {...model,itemOffset,total:model.items.length,items:model.items.slice(itemOffset,model.selected+span+1)}
      }
      const exit = menuAction('back',pending ? 'Cancel' : 'Back')
      const check = menuAction('select','Check')
      const full = pending ? [exit] : [check,menuAction('actions','Actions'),menuAction('clear','Clear'),exit]
      return {mode:'picker',single:true,title:'Add to '+consoleName,directory,extensions,
        field:field.cursor,warning,busy:!!pending,editable:!pending,
        items:[],itemOffset:0,top:0,shortcuts:{full,short:pending ? [exit] : [check,exit]}}
    }}
  return page
}

// The prompt keeps its edit buffer when the player moves into the listing.
// Only the visible window crosses the controller/view boundary.
export function directoryPicker({browser,extensions,resolve,display,review,changed,
  value='',warning,back='library',system,locating=false,consoleName,preferred=false,restore}) {
  let field = textField(value), listing = restore?.listing ?? (!locating && !value), selected = 0, top = 0, count = 24
  let entries = [], places, directory, pending, inspection, started = false, closed = false
  let hasFiles = false, showFiles = false, choices
  const paint = {kind:'paint'}
  function cancel() {
    inspection?.abort()
    inspection = undefined
    if (pending && started) browser.cancel()
    pending = undefined
  }
  function close() {
    closed = true
    cancel()
    browser.close()
  }
  function showPlaces() {
    places = {items:browser.places,selected,top}
    selected = top = 0
    listing = true
  }
  function show(result) {
    if (result.kind === 'error') warning = result.message
    if (result.kind === 'completion') field = textField(result.text)
    if (result.kind === 'listing') {
      const previous = directory
      directory = result.directory
      const files = result.entries.filter(item => !item.directory)
      hasFiles = files.length > 0
      entries = files.concat(result.entries.filter(item => item.directory))
      const parent = resolve(directory,'..') !== directory
      if (parent) entries.unshift({name:'..',directory:true})
      selected = top = 0
      if (listing && entries.length) {
        const returning = previous && resolve(previous,'..') === directory
          ? entries.findIndex(item => resolve(directory,item.name) === previous) : -1
        selected = returning >= 0 ? returning : parent && entries.length > 1 ? 1 : 0
      }
      places = undefined
    }
    return paint
  }
  async function run(job) {
    try {
      const result = await job
      if (pending !== job || !result) return
      if (result.kind === 'path') {
        inspection = new AbortController()
        const next = await review({path:result.path,directory,signal:inspection.signal,
          input:field.value,system,restore:{listing,name:entries[selected]?.name,top},folder:!!result.folder,entries:result.entries})
        if (pending !== job) return
        return next?.kind === 'error' ? show(next) : next
      }
      if (result.kind === 'listing') {
        field = textField()
        // A typed directory, cd or ls shows results without taking focus.
        showFiles = !listing
      }
      return show(result)
    } catch {
      if (pending !== job) return
      warning = 'Could not preview this selection. Check the path and try again.'
      return paint
    }
  }
  // In a live terminal the input queue remains free to cancel a slow volume.
  function begin(job) {
    warning = undefined
    pending = job
    const work = run(job).then(next => {
      if (pending !== job || closed) return
      inspection = undefined
      pending = undefined
      if (changed) changed(page,next === paint ? undefined : next)
      return next
    })
    return changed ? paint : work
  }
  async function previewFolder(item) {
    const target = item?.directory && item.name !== '..'
      ? await browser.inspect(resolve(directory,item.name)) : browser.current
    if (target?.kind !== 'listing') return target
    return {kind:'path',path:target.directory,folder:true,entries:target.entries}
  }
  function toPrompt() {
    listing = showFiles = false
    if (places) {
      selected = places.selected
      top = places.top
      places = undefined
    }
  }
  function prompt(method) {
    const text = field.value
    const job = page.ready.then(() => {
      if (pending === job) return browser[method](text)
    })
    return begin(job)
  }
  function actions() {
    const exit = menuAction('back',places || listing && (field.value || locating) ? 'Prompt' : field.value ? 'Clear' : 'Back')
    const item = (places?.items ?? entries)[selected]
    const open = listing ? places || item?.directory : /^(cd(?: |$)|ls$)/.test(field.value)
    const browse = !listing && (!started || directory) && menuAction('down','Files')
    const enter = !pending && (listing ? item : field.value || browse) &&
      menuAction('select',!listing && !field.value ? 'Browse' : open ? 'Open' : locating ? 'Locate' : 'Preview')
    const folder = listing && directory && !pending && !locating && !places && menuAction('folder','Review folder')
    const locations = !places && started && browser.places?.length && menuAction(listing ? 'places' : 'up','Places')
    const help = listing ? [locations,menuAction('path','Path')].filter(Boolean) : []
    const full = listing ? [places && menuAction('move','Move'),enter,folder,exit]
      : [enter,menuAction('complete','Complete'),locations,browse,exit]
    const secondary = started && !pending ? [locations,listing && menuAction('path','Enter path'),
      browse && menuAction('down','Browse files'),folder].filter(Boolean) : []
    return {full:full.filter(Boolean),short:[enter,exit].filter(Boolean),help,secondary}
  }
  function handle(command) {
    if (!command || closed) return
    if (choices) {
      if (command.type !== 'cancel') return choices.handle(command)
      choices = undefined
      return paint
    }
    if (command.type === 'search' && started && !pending) return field.edit('Enter path', () => {
      toPrompt()
      warning = undefined
    })
    if (command.type === 'actions' && !command.repeated) {
      const {secondary} = actions()
      if (!secondary.length) return
      choices = actionMenu(secondary, action => {
        choices = undefined
        return execute(action)
      })
      return paint
    }
    if (command.type === 'cancel') {
      cancel()
      warning = undefined
      if (places || listing && (locating || field.value)) toPrompt()
      else if (field.value) field = textField()
      else { close(); return {kind:back,system} }
      return paint
    }
    const key = command.type === 'ui' ? command.key : undefined
    const name = key && !key.ctrl && !key.meta && !key.super && !key.hyper ? key.name : undefined
    if (command.repeated && ['return','tab','i'].includes(name) && (listing || name !== 'i')) return
    if (command.type === 'paste') {
      toPrompt()
      field = textField()
    }
    const {full,help} = actions()
    return execute(name && menuCommand([...full,...help],name),command,name)
  }
  function execute(action,command,name) {
    if (action === 'places' || action === 'up') {
      cancel()
      showPlaces()
      warning = undefined
      return paint
    }
    if (listing) {
      const list = places?.items ?? entries
      const item = list[selected]
      if (action === 'path') {
        cancel()
        toPrompt()
      } else if (pending) return
      else if (action === 'folder') {
        return begin(previewFolder(item))
      } else if (action === 'select') {
        if (places) return begin(browser.open(item.path))
        const path = resolve(directory,item.name)
        return begin(item.directory ? browser.open(path) : Promise.resolve({kind:'path',path}))
      } else {
        const next = listSelection(selected, list.length, count, name, command.repeated)
        if (next === undefined) return
        selected = next
      }
      warning = undefined
      return paint
    }
    if (action === 'down' || (action === 'select' && !field.value)) {
      cancel()
      listing = true
      warning = undefined
      return paint
    }
    if (action === 'complete') return prompt('complete')
    if (action === 'select') return prompt('submit')
    if (['return','up','down','pageup','pagedown'].includes(name)) return
    const edited = field.handle(command)
    if (edited === undefined) return
    cancel()
    showFiles = false
    warning = edited ? undefined : 'Enter one path without control characters.'
    return paint
  }
  const page = {screen:locating ? 'locate' : 'add',get owner() { return choices ? 'menu' : 'field' },system,handle,close,
    painted(view) {
      if (choices) return choices.painted(view)
      if (!view?.count) return
      count = view.count
      top = view.top
    },
    get value() { return field.value },
    get model() {
      if (choices) return choices.model
      const {secondary,...shortcuts} = actions()
      const span = Math.max(count,24)
      const browsing = listing || showFiles
      const list = places?.items ?? (browsing ? entries : [])
      const index = browsing ? selected : 0
      const start = Math.max(0,index-span)
      const end = Math.min(list.length,index+span+1)
      const items = list.slice(start,end).map(item => places
        ? {id:'folder',label:item.name === 'Last import' ? item.name + ' · ' + display(item.path) : item.name}
        : {label:item.name+(item.directory ? '/' : ''),id:item.directory ? 'folder' : 'file'})
      return {mode:'picker',title:locating ? 'Locate game' : consoleName ? 'Add to ' + consoleName : 'Add game',directory:directory ? display(directory) : '',extensions,
        field:listing ? field.value : field.cursor,listing,warning,busy:!started || !!pending,
        prompt:!browsing,locating,
        places:!!places,empty:started && browsing && !places && !hasFiles,
        items,total:list.length,itemOffset:start,selected:index,top:browsing ? top : 0,
        editable:started && !pending,pickerActions:secondary.length > 0,shortcuts}
    }}
  page.ready = browser.start(preferred).then(result => {
    started = true
    if (!closed && result) {
      show(result)
      if (preferred && result.kind === 'error' && listing) showPlaces()
      if (restore && result.kind === 'listing') {
        const index = entries.findIndex(item => item.name === restore.name)
        if (index >= 0) { selected = index; top = restore.top }
      }
      changed?.(page)
    }
  })
  return page
}
