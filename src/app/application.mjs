import {defaultTheme} from '../contracts/themes.mjs'
import {defaultMenuSize} from '../data/settings.mjs'
import {freshRoot, home} from '../data/root.mjs'
import {openSettingsV2} from '../data/settings-writer.mjs'
import {openCurrentWriter} from '../data/upgrade/replay.mjs'
import {inspectAudio} from './probe.mjs'
import {frameTimer} from '../runtime/frames.mjs'
import {openMeasuredTerminal} from '../terminal/session.mjs'
import {openGamepad, shortcutWarning} from './supervisor.mjs'
import {openRunner as productionRunner,openVerified} from './controller.mjs'
import {resolveLaunch,launchResolved,videoOptions} from './launch.mjs'
import {switchGame} from './switch.mjs'
import {menuShortcuts,xboxMenu} from '../ui/menu.mjs'
import {textField} from '../ui/field.mjs'
import {inputFocus} from '../ui/controls/focus.mjs'
import {menuMotion, paintScreen} from '../ui/screen.mjs'
import {leaveDecision} from '../ui/screens/pause.mjs'
import {libraryPages} from './library.mjs'
import {navigation, playSession} from './routes.mjs'

const windows = process.platform === 'win32'
const dropPrefix = windows ? /^['"]?(?:[a-z]:[\\/]|file:\/\/\/)/i : /^['"]?(?:\/|file:\/\/)/i

function usage(publicMessage) {
  throw Object.assign(Error('Launch failed.'),{publicMessage})
}

// Call only after interactive admission. Looking at an older library is
// passive until a menu action or the storage worker needs to write.
export async function runApplicationV2(request, options) {
  if (!options?.pages?.resolve || !options.openRunner) throw Error('Missing player services.')
  return runApplication(request,{...options,initialize:true})
}

// Only the controller reads the terminal. Game edges go straight to the
// runner, independent of the view. Menus serialize their own decisions.
export async function runApplication(request,{root=home,measure=false,audioSink,observe,openSession=openMeasuredTerminal,
  initialize=false,scripted=false,pages=libraryPages,resolve=pages.resolve ?? resolveLaunch,openRunner:createRunner=productionRunner,openFeedback,
  audioProbe=inspectAudio,onGamepad,openPad=openGamepad,pad}={}) {
  const {openMenu} = pages
  const focus=inputFocus({owner:'menu'})
  const openRunner = options => createRunner({...options, presentPosition})
  const explicit=['resume','open','demo'].includes(request.kind)
  const initial=await resolve(request,{root,changed})
  if (explicit && initial.error && ['open','library','home','setup'].includes(initial.screen))
    usage(initial.message ?? 'Run tames doctor and check the game path.')
  if (initialize && !initial.error && ['home','library'].includes(initial.screen) && freshRoot(root)) {
    const writer = await openCurrentWriter(root,{registry:pages.systems})
    writer.close()
  }
  let owner,game,play,pane,page,interrupted,question,closing=false,checking=true,returningHome=false
  let editor, searchDraft, usingPad=false, lastPadDisconnect=0
  let pathTarget, pendingText, stopGamepad, padHint, hintTimer
  const literalText = () => !editor && page?.pathField
  let failed=explicit && !!initial.error,padTimer,fatal,queue=Promise.resolve()
  const timer=frameTimer(frame,problem)
  let waitingForPane,lastHold,feedback
  const motion = menuMotion(() => redraw(true))
  let theme = defaultTheme, menuSize = defaultMenuSize, reducedMotion = false
  const reduce = () => reducedMotion || process.env.TAMES_REDUCED_MOTION === '1'
  function appearance(actual) {
    theme = actual?.theme ?? theme
    menuSize = actual?.menuSize ?? menuSize
    reducedMotion = actual?.reducedMotion ?? reducedMotion
  }
  if (pages.systems && initial.screen !== 'ready') {
    try {
      const report = openSettingsV2({root,registry:pages.systems,system:initial.system ?? pages.systems.ids[0]}).review()
      if (!report.needsChoice) appearance(report.actual)
    } catch { /* Settings owns recovery. Leave the default menu readable. */ }
  }
  let pictureSequence = 0
  async function presentPosition({session, branch, frame, frameNumber}) {
    if (!usablePane() || closing) throw Error('No active terminal.')
    const epoch = focus.interrupt(), sequence = ++pictureSequence
    const pending = {action:'frame', kind:'first', force:true, session, branch, frame, frameNumber,
      ...(play && videoOptions(play.settings,pane)),
      pane, paneRevision:pane.epoch, geometry:pane.epoch, epoch, sequence, ticket:sequence}
    const receipt = await owner.view.request('frame', pending)
    if (!usablePane() || closing || pane !== pending.pane || epoch !== focus.status().epoch)
      throw Error('Terminal changed during load.')
    return {pending,receipt}
  }
  const context=()=>({pane,runner:game?.runner,play,presentPosition,reducedMotion:reduce()})
  const refresh=()=>owner.pane.refresh('retry')
  const nav=navigation({pages,root,flags:request.flags,context,open,refresh,changed})
  function changed(current,next) {
    if (!current || editor || page!==current) return
    feedback?.update(next ?? current,play,focus.status().focused)
    if (!next || current===next) return redraw(current.screen === 'console' || !!current.animating)
    enqueue(()=>{ if (!editor && page===current) return action(next) })
  }

  function problem(error) {
    if (closing || fatal || error.code === 'ECHILD' && error.session) return
    if (game && error.session===game.runner.ready.session && error.saves?.failed) {
      enqueue(()=>recover(error))
      return
    }
    fatal=error
    closing=true
    owner?.force('controller')
  }
  function enqueue(operation) {
    queue=queue.then(()=>{if (!closing) return operation()}).catch(problem)
  }
  function guidance(message) {
    if (closing || padHint === message) return
    clearTimeout(hintTimer)
    padHint = message
    if (message) hintTimer = setTimeout(() => guidance(), 5000)
    if (page) redraw(true)
    // Also repaint a stationary frame whose pixels have not changed.
    else if (play && focus.status().owner==='play' && focus.status().visible) focus.beginPaint(true)
  }
  function paint(keepFocus = false) {
    if (closing || checking || !pane || !focus.status().focused || waitingForPane && !focus.status().tiny) return
    if (!page && !focus.status().tiny) return
    const current=editor ?? page
    // Only an accepted setting follows the player out of Appearance or Menu size.
    appearance(current?.report?.actual ?? play?.settings?.actual)
    const model={theme,menuSize,...current?.model,playing:!!play,canDetach:focus.canDetach() && !returningHome}
    if (padHint && !model.warning && model.field == null && !model.consequence) model.warning=padHint
    if (!model.items) model.items=[]
    if (model.warning || model.field != null || reduce()) motion.stop()
    else motion.decorate(model)
    if (editor) model.shortcuts=menuShortcuts(editor.screen,model)
    else if (current && pages.shortcuts) model.shortcuts ??= pages.shortcuts(current.screen, model)
    if (current && usingPad) xboxMenu(current,model)
    if (pane.protocol==='blocks' || request.flags?.video==='blocks') {
      model.graphics=false
      if (model.aside?.art && !['home','deck'].includes(model.aside.art)) model.aside=undefined
    }
    return paintScreen(owner.view,focus,model,{keepFocus}).then(result=>{
      if (current!==(editor ?? page) || !result.visible) return
      current?.painted?.(result)
      pathTarget = result.accepts && literalText() ? current : undefined
      const waiting = pendingText
      pendingText = undefined
      if (waiting?.text && pathTarget === waiting.page && (!waiting.drop || dropPrefix.test(waiting.text)))
        input({type:waiting.type,text:waiting.text})
    })
  }
  function redraw(keepFocus = false) { paint(keepFocus)?.catch(problem) }
  async function frame() {
    if (checking || page || !play || closing || focus.status().owner!=='play') return
    const current=play
    const result=await current.draw(usingPad)
    if (result) return {fps:result.fps ?? current.info.fps,protocol:current.output.protocol,outcome:result.outcome}
  }
  function show(next) {
    editor=searchDraft=undefined
    if (next && !feedback) feedback=openFeedback?.({root})
    feedback?.update(next,play,focus.status().focused)
    if (page!==next) {
      pathTarget = pendingText = undefined
      motion.stop()
      if (pages.systems && !reduce() && focus.status().focused) {
        if (next?.screen === 'home') motion.begin('home')
        if (next?.screen === 'pause' && !page) motion.begin('pause')
      }
      if (['console','library','add','locate','import'].includes(page?.screen) && page!==interrupted) page.close?.()
      clearInterval(padTimer)
      page=next
      // Never let the expiry timer supersede an unacknowledged first
      // picture or the first repaint after a resize or focus change.
      if (page?.expire) padTimer=setInterval(()=>{
        if (focus.status().visible && page.expire()) redraw()
      },150)
    }
    if (next || focus.status().owner!=='play') focus.show(next ? next.owner ?? 'menu' : 'play')
    if (next || focus.status().tiny) redraw()
    if (next) timer.stop()
    else timer.start()
  }
  async function recover(reply) {
    if (closing || !game || reply?.session && reply.session!==game.runner.ready.session ||
        focus.status().failed) return
    if (reply?.status) play.update(reply)
    stopGamepad?.invalidate?.()
    interrupted=page
    focus.failure(true)
    show(await nav.recovery(undefined,reply?.saves?.recovery ?? game.report,true))
  }
  // switchGame has reserved the destination and owns the menu queue
  // until the user responds. Route this dialog independently of that queue.
  async function confirmLeave() {
    if (closing) return false
    const answer=Promise.withResolvers()
    question={page:leaveDecision(()=>true,()=>false),answer}
    try {
      show(question.page)
      return await answer.promise
    } finally {
      focus.interrupt()
      question=undefined
    }
  }
  function usablePane() {
    return !checking && focus.status().focused && pane?.state.columns>=12 && pane.state.rows>=5
  }
  function waitForPane(signal) {
    if (signal?.aborted) return
    focus.interrupt()
    if (closing) return
    if (usablePane()) return pane
    const wait=waitingForPane??=Promise.withResolvers()
    signal?.addEventListener('abort',()=>{
      if (waitingForPane===wait) finishWait()
    },{once:true})
    return wait.promise
  }
  function finishWait(reading) {
    waitingForPane?.resolve(reading)
    waitingForPane=undefined
  }
  // Keep the same writer and receipt. A direct launch can reach play
  // without ever showing a menu where the keyboard hint could appear.
  const playView = {
    get paneRevision() { return owner.view.paneRevision },
    request(type,data) {
      if (padHint && type==='frame') data={...data,hideHud:false,
        label:padHint+'   '+(data.label ?? ''),shortLabel:padHint+'   '+(data.shortLabel ?? '')}
      return owner.view.request(type,data)
    }
  }
  function launchOptions(choice) {
    stopGamepad?.invalidate?.()
    lastHold=undefined
    return {root,pane,choice,view:pad ? playView : owner.view,measure,audioSink,scripted,resolve,openRunner,setRunner:owner.setRunner,
      confirmLeave,rollbackPane:waitForPane,onSaveFailure:reply=>enqueue(()=>recover(reply)),
      async beforePresent(runner,signal) {
        // Until adoption only the outgoing game receives terminal events.
        // Carry any interruption across the handoff, even if it ended
        // while the new runner was opening. The next key only wakes play.
        for (;;) {
          const current=await waitForPane(signal)
          if (signal.aborted) return
          if (!current || !lastHold) return current
          const observed=lastHold
          lastHold=undefined
          await runner.request('event',observed)
          if (signal.aborted) return
          const {columns,rows}=current.state
          await runner.request('event',observed.type==='blur' ? {type:'focus'} : {type:'resize',columns,rows})
        }
      }}
  }
  async function open(next,choice) {
    const options=launchOptions(choice)
    if (!game) return openVerified(next,options)
    const result=await switchGame(game,next,options)
    if (result.left) {
      game=play=undefined
      focus.replace({owner:'menu'})
      return nav.route({kind:'library',warning:'Could not open the next game.'},page)
    }
    if (result.runner===game.runner && result.screen==='recovery') {
      await recover(await game.runner.request('status'))
      return page
    }
    if (result.switched || !result.runner || result.screen==='recovery') return result
    if (result.first!==game.first) {
      bindPlay(result)
      focus.show('pause')
      play.update(await game.runner.request('event',{type:'menu'}))
    }
    return result.failure ?? play.pause()
  }
  function bindPlay(next) {
    stopGamepad?.invalidate?.()
    game=next
    play=playSession(next,{pane,focus,pauseMenu:pages.pauseMenu})
    if (next.first.picture.geometry!==pane.epoch) play.resize(pane)
    // A hold can arrive after beforePresent, even ending before adoption.
    // Active holds are already known to the pane, but not the new runner.
    const {tiny,focused}=focus.status()
    if (tiny) dispatchTerminal({type:'resize',columns:0,rows:0})
    if (!focused) dispatchTerminal({type:'blur'})
    if (lastHold && focused && !tiny && !next.first.status.reasons.includes('wake')) {
      const blur=lastHold.type==='blur'
      const {columns,rows}=pane.state
      terminal(blur ? {type:'focus',focused:false} : lastHold)
      terminal(blur ? {type:'focus',focused:true} : {type:'resize',columns,rows})
    }
  }
  async function adopt(next) {
    if (closing) return next.runner.disconnect()
    try { owner.setRunner(next.runner) }
    catch (error) { await next.runner.disconnect(); throw error }
    await nav.dispose()
    failed=false
    bindPlay(next)
    observe?.({owner,game,play})
    if (next.screen==='recovery') return recover()
    if (focus.status().paused) return show(await play.pause())
    show(undefined)
  }
  function runnerFailed(runner, exit) {
    if (closing || game?.runner !== runner) return
    timer.stop()
    feedback?.cancel()
    focus.interrupt()
    question?.answer.resolve(false)
    const current = game
    current.delivery.close()
    enqueue(async () => {
      if (game !== current) return
      await nav.dispose()
      await finishReturnHome(current,exit.quarantined
        ? 'Game exit unconfirmed. This game is blocked until its process exits.'
        : 'Game stopped. Reopen it to resume from the last confirmed save.')
    })
  }
  async function finishReturnHome(current, warning = shortcutWarning(current.runner.receipt)) {
    stopGamepad?.invalidate?.()
    current.delivery.close()
    game = play = undefined
    returningHome = false
    focus.replace({owner:'menu'})
    const homePage = await openMenu({kind:'home'}, {root, pane})
    if (warning && homePage.model) {
      const base = homePage
      const wrapped = {...base, get model() { return {...base.model, warning} }}
      return show(wrapped)
    }
    show(homePage)
  }
  async function memoryFailure() {
    returningHome = false
    show(await play.pause('Cartridge save failed. Still paused. Try leaving again.'))
  }
  async function returnHome({leaveWithoutSaving = false} = {}) {
    if (!game) return show(await openMenu({kind:'home'}, {root, pane}))
    const current = game
    returningHome = true
    owner.setRunner(undefined)
    try {
      const exit = await current.runner.close({leaveWithoutSaving, destination:'home'})
      if (exit.code !== 0) return runnerFailed(current.runner,exit)
      if (!leaveWithoutSaving && !current.runner.receipt) {
        throw Object.assign(Error('Unconfirmed save.'), {type:'failure', action:'close'})
      }
      await finishReturnHome(current)
    } catch (error) {
      if (!closing && error.type === 'failure' && error.action === 'close') {
        owner.setRunner(current.runner)
        if (leaveWithoutSaving) return memoryFailure()
        await recover(await current.runner.request('status'))
        return
      }
      returningHome = false
      if (error.code === 'ECHILD') return runnerFailed(current.runner,await current.runner.closed)
      await current.runner.disconnect()
      throw error
    }
  }
  async function close({discard=false,leaveWithoutSaving=false}={}) {
    if (closing) return
    feedback?.cancel()
    focus.stopRepeat()
    closing=true
    if (discard) owner.setRunner(undefined)
    const result=await owner.close({leaveWithoutSaving})
    if (!result.closed) {
      closing=false
      if (leaveWithoutSaving) return memoryFailure()
      if (result.reason==='storage') await recover(await game.runner.request('status'))
    }
  }
  async function action(next) {
    if (closing || !next) return
    // Editing borrows the display without replacing or closing the source page.
    if (next.screen==='editor') {
      pathTarget = pendingText = undefined
      editor=next
      focus.show(editor.owner)
      return redraw()
    }
    if (next.kind==='end-edit') {
      if (next.result?.kind==='search') {
        searchDraft={epoch:focus.status().epoch,field:next.result.draft}
        return action({kind:'search',view:next.result.view})
      }
      editor=undefined
      focus.show(page.owner ?? 'menu')
      return redraw()
    }
    if (next.runner) return adopt(next)
    if (next.handle) {
      if (explicit && next.screen==='import' && next.error) failed=true
      if (next.screen==='settings' || next.screen==='settings-choice') await nav.route(next,page)
      return show(next)
    }
    switch (next.kind) {
      case 'quit': return close()
      case 'detach':
        if (returningHome && game) return returnHome({leaveWithoutSaving:false})
        return close()
      case 'return-home': return returnHome({leaveWithoutSaving:false})
      case 'return-home-unsaved': return returnHome({leaveWithoutSaving:true})
      case 'discarded': return close({discard:true})
      case 'leave': return close({leaveWithoutSaving:true})
      case 'recovered':
        returningHome = false
        play.update(next.response)
        focus.failure(false)
        show(interrupted)
        interrupted=undefined
        return
      case 'resume':
        stopGamepad?.invalidate?.()
        if ((await play.resume())?.kind==='play' && focus.status().owner==='play') show(undefined)
        return
      case 'paint':
        if (editor) return redraw()
        if (!literalText()) pathTarget = pendingText = undefined
        if (focus.status().owner!==(page.owner ?? 'menu')) focus.show(page.owner ?? 'menu')
        return redraw(!!page?.animating)
      case 'retry-audio': return action(await play.retryAudio())
      case 'retry-video': {
        const source=page
        await refresh()
        if (source?.screen==='pause' && page===source) show(await play.retryVideo())
        return
      }
    }
    const result=await nav.route(next,page)
    if (next.kind==='search' && searchDraft?.epoch===focus.status().epoch &&
        result?.screen==='library' && result.owner==='field' && searchDraft.field.value)
      await result.handle({type:'search-draft',field:searchDraft.field})
    if (result?.runner) return adopt(result)
    if (result?.handle) return show(result)
    if (result) return action(result)
  }
  function terminal(event) {
    const wasFocused=focus.status().focused
    const command=focus.route(event,performance.now())
    if (event.type==='focus') {
      if (event.focused) feedback?.update(page,play,true)
      else feedback?.cancel()
    }
    if (!command) return
    if (command.data.type!=='focus' || !wasFocused) {
      motion.stop()
      page?.clear?.()
    }
    if (event.type === 'resize' || !event.focused) pendingText = undefined
    if (command.data.type==='blur' || (event.type==='resize' && focus.status().tiny)) lastHold=command.data
    if (game && !game.runner.stopping) dispatchTerminal(command.data)
  }
  function dispatchTerminal(data) {
    const current=play
    current.dispatch({type:'event',data}).then(result=>{
      if (current===play && result?.kind==='recovery') enqueue(()=>recover())
    }).catch(problem)
  }
  function input(event) {
    if (closing) return
    if (event.type==='focus') {
      // Only the reader can grant focus. Synthetic runner events cannot.
      stopGamepad?.focus?.(event.focused)
      return terminal(event)
    }
    if (padHint && event.type==='key' && event.key.eventType!=='release') guidance()
    if (event.key?.ctrl && event.key.name==='c' && event.key.eventType!=='release') return owner.force('SIGINT')
    if (game?.runner.stopping) return
    // Explorer and Finder can split a drop across focus-in. Replay only
    // literal text after the same field paints again, never key presses.
    if ((event.type === 'text' || event.type === 'paste') && literalText() && pathTarget === page) {
      const state = focus.status()
      if (!state.visible && !state.tiny && !checking && state.owner === 'field') {
        if (event.type === 'paste' || !pendingText) {
          pendingText = {page,drop:!state.focused,type:windows && !state.focused ? 'paste' : event.type,text:''}
        }
        // Leave room for the field's optional CRLF. Never replay a truncated path.
        if (pendingText.text === undefined) return
        if (pendingText.text.length + event.text.length > 16384 + 2) pendingText.text = undefined
        else {
          pendingText.text += event.text
          if (pendingText.drop && !dropPrefix.test(pendingText.text)) {
            const prefix = pendingText.text.replace(/^['"]/,'')
            if (!windows || !/^[a-z]:?$/i.test(prefix) && !'file:///'.startsWith(prefix.toLowerCase()))
              pendingText = undefined
          }
        }
        return
      }
    }
    const accepted=performance.now()
    // Legacy expiry uses one clock across games. Runner timestamps restart on open.
    const command=focus.route(event,accepted,page?.screen==='console')
    // Home search can take a catalog read. Carry literal edits only, never
    // actions or input from a previous focus or terminal size.
    if (searchDraft && searchDraft.epoch!==focus.status().epoch) searchDraft=undefined
    if (searchDraft) {
      if (event.type==='paste') searchDraft.field.handle(event)
      else if (command?.type==='ui') searchDraft.field.handle(command)
      return
    }
    if (command) dispatch(command,accepted)
  }
  function gamepad(snapshot) {
    if (closing) return
    const accepted=performance.now()
    const commands=focus.gamepad(snapshot)
    // A valid disconnect opens Pause during play and clears the current page elsewhere.
    if (commands.length && !snapshot.held) {
      lastPadDisconnect=focus.status().inputEpoch
      usingPad=false
    }
    onGamepad?.(snapshot)
    if (game?.runner.stopping) return
    for (const command of commands) {
      if (command.type==='disconnect') {
        page?.clear?.()
        redraw()
      } else dispatch(command,accepted,snapshot.held ? focus.status().inputEpoch : undefined)
    }
  }
  function updateSource(command,padEpoch) {
    const edge=command.data ?? command
    if (edge.down===false || edge.repeated || command.key?.repeated || command.key?.eventType==='repeat') return
    // A successful action can change focus itself, for example by closing Pause search.
    if (padEpoch!==undefined && padEpoch<lastPadDisconnect) return
    usingPad=padEpoch!==undefined
  }
  function dispatch(command,accepted,padEpoch) {
    if (command.data?.action==='menu' || command.data?.type==='back') stopGamepad?.invalidate?.()
    const active=play,source=editor ?? page
    const settling = motion.active
    motion.stop()
    if (command.type==='key' && command.data.action==='detach' && (question || returningHome)) {
      focus.cancelExit()
      return
    }
    if (question && source===question.page && ['ui','cancel'].includes(command.type)) {
      const {answer}=question
      const cue=feedback?.begin(source,command,accepted)
      Promise.resolve(source.handle(command)).then(result=>{
        if (result!==undefined) updateSource(command,padEpoch)
        cue?.(result,page)
        if (typeof result==='boolean') answer.resolve(result)
        else if (result?.kind==='paint') redraw()
      }).catch(error=>{answer.resolve(false);problem(error)})
      return
    }
    if (command.type==='event' || command.type==='key') {
      if (!active) return
      updateSource(command,padEpoch)
      active.dispatch(command,game.runner.now()).then(next=>{
        if (!next || active!==play) return
        enqueue(async()=>{
          if (active!==play) return
          if (next.kind==='play') {
            if (command.type==='event' && source===page && focus.status().owner==='play') show(undefined)
          } else await action(next)
        })
      }).catch(problem)
      return
    }
    if (!source) return
    if (!active && source.screen==='home' && command.type==='ui' && command.key.name==='/' &&
        !command.key.ctrl && !command.key.meta && !command.repeated) {
      searchDraft={epoch:focus.status().epoch,field:textField('',256)}
    }
    enqueue(async()=>{
      if (source!==(editor ?? page) || active!==play) return
      if (padEpoch!==undefined && padEpoch!==focus.status().inputEpoch) return
      if (padEpoch!==undefined && command.repeated && !focus.holding(command)) return
      const cue=feedback?.begin(source,command,accepted)
      const moving = pages.systems && !reduce() && !command.repeated &&
        (source.screen === 'home' || source.screen === 'pause' && source.owner === 'pause') &&
        ['up', 'down'].includes(command.key?.name)
      const before = moving && source.model.selected
      const intent=await source.handle(command)
      // A stray key or an unavailable direction has no menu action.
      if (intent) updateSource(command,padEpoch)
      if (padEpoch!==undefined && intent?.kind==='paint') {
        focus.repeat(command,source,next=>{
          if (!closing && !game?.runner.stopping) dispatch(next,performance.now(),focus.status().inputEpoch)
        })
      }
      if (moving && intent?.kind === 'paint' && before !== source.model.selected && source === page)
        motion.begin('nudge')
      if (intent) await action(intent)
      else if (settling) redraw(true)
      else if (!focus.status().visible && !editor) show(source)
      if (!closing) cue?.(intent,editor ?? page)
    })
  }
  function invalidate(epoch,reason,{width,height}) {
    checking=true
    game?.delivery.invalidate()
    terminal({type:'resize',columns:width,rows:height})
  }
  function report(reading) {
    const retained = pane === reading
    pane=reading
    checking=false
    focus.keyboard(pane.source,performance.now())
    if (!retained) play?.resize(pane)
    if (page?.screen === 'settings' || page?.screen === 'menu-size') page.recheck?.(pane).catch(problem)
    if (waitingForPane && usablePane()) return finishWait(pane)
    redraw()
  }

  owner=await openSession({onInput:input,literalText,onRunnerFailure:runnerFailed,output:{measure},pane:{audio:audioProbe,invalidate,report}})
  owner.closed.then(()=>{closing=true;stopGamepad?.();finishWait();question?.answer.resolve(false)})
  try {
    await owner.measured
    if (!closing && pane) {
      // Rex may omit the first focus report. Never replace a real report.
      if (!scripted && pad !== false) stopGamepad = openPad(gamepad, {
        ...pad, paneFocus:focus.status().paneFocus, guidance,
        initialFocus: (pad?.platform ?? process.platform)!=='win32' && pane.focus==='supported' && focus.status().paneFocus===undefined
          ? () => terminal({type:'focus',focused:true}) : undefined
      })
      let result=initial
      if (initial.screen==='ready') {
        let {launchDeadline}=initial
        // Only the initial wait for the player is idle. Probing, writing
        // the prompt and presenting a runner still consume launch time.
        if (!usablePane()) {
          if (!checking) await owner.view.request('text',focus.status().focused ? 'Enlarge the terminal' : 'Waiting for focus')
          const wait=waitForPane()
          const idle=waitingForPane && process.hrtime.bigint()
          if (!await wait) return {...await owner.closed,failed}
          if (idle!==undefined && launchDeadline!==undefined)
            launchDeadline+=Number(process.hrtime.bigint()-idle)/1e6
        }
        result=await launchResolved(openRunner,{...initial,launchDeadline,resumePaused:initial.resumePaused || !!lastHold},launchOptions())
        if (closing) {
          await result.runner?.disconnect()
          return {...await owner.closed,failed}
        }
      } else if (['home','library','setup','repair'].includes(initial.screen))
        result=await openMenu(request,{root,pane,initial})
      failed=explicit && !!result.error
      if (result.screen==='setup' && result.error && explicit) usage(result.message)
      await action(await nav.initial(request,result))
    }
    const status=await owner.closed
    if (fatal) throw fatal
    return {...status,failed}
  } catch(error) {
    await owner.force('startup')
    throw error
  } finally {
    closing=true
    focus.stopRepeat()
    timer.stop()
    motion.stop()
    clearTimeout(hintTimer)
    clearInterval(padTimer)
    game?.delivery.close()
    if (['console','library','add','locate','import'].includes(page?.screen)) page.close?.()
    if (interrupted?.screen==='library') interrupted.close?.()
    try { await nav.dispose() }
    finally { await feedback?.close() }
  }
}
