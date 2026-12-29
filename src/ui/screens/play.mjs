import {bindings} from '../controls/bindings.mjs'
import {inputFocus} from '../controls/focus.mjs'
import {pauseMenu,leaveDecision} from './pause.mjs'

export function playScreen({title, info, session, snapshots, resumed, first, warning:gameWarning,
  settings:initial, pane, focus, now, videoFor, changed, controls, frames, pauseMenu:openPause = pauseMenu}) {
  let settings=initial
  let keys=bindings(settings),status=first.status,audio=first.audio,output=first.picture
  let note,until=0,latest=0,force=true,videoRetryPending=false
  const exit=snapshots?'Detach':'Leave'
  const router={session,source:pane.source,paused:status.reasons.includes('menu'),wake:status.reasons.includes('wake'),
    profile:info,resolve:key=>keys.resolve(key),emergencyDetach:snapshots}
  // The first frame has a runner-local ticket. Only a validated current
  // picture can acknowledge the new controls in the terminal's epoch.
  const epoch=focus ? focus.replace(router) : output?.epoch
  focus ??= inputFocus(router)
  if (first.presented && !focus.status().paused && output.geometry===pane.epoch && frames.isCurrentPicture(output))
    focus.presented(epoch)
  function flash(text,duration=1400) { note=text; until=now()+duration }
  if (resumed) flash('Resumed')
  function warning({usingPad, paused}) {
    const warnings=[]
    if (status.reasons.includes('storage')) warnings.push('Save failed')
    if (audio.failed) {
      const key=keys.name('mute')
      warnings.push(paused ? 'Audio off' : usingPad ? 'Audio off · Pause to retry'
        : 'Audio off · '+key+' Retry or Pause')
    }
    if (settings.temporaryOnly) warnings.push('Temporary settings · '+settings.errors[0].field)
    if (gameWarning) warnings.push(gameWarning)
    return warnings.join(' · ')
  }
  const padHelp='LS click Pause'+(info?.speeds?.includes(4) ? '   RT 4×' : '')
  function picture(usingPad=false) {
    const video=videoFor(settings,pane)
    const help=usingPad ? padHelp+'   Menu Start   View Select' : keys.hint('play',exit)
    const wake=status.reasons.includes('wake')
    const error=warning({usingPad})
    const feedback=now()<until?note:status.speed===4?'4×':''
    const sign=wake ? (usingPad?'Press A to resume':'Press a key to resume') : feedback
    const label=[error,sign,video.video==='Blocks'?'Blocks':'',help,title].filter(Boolean).join('   ')
    const shortHelp=usingPad ? padHelp : 'Esc Pause  '+keys.name('detach').split(' / ')[0]+' '+exit
    const shortLabel=[error,sign,video.video==='Blocks'?'Blocks':'',shortHelp]
      .filter(Boolean).join('  ')
    return {...video,hideHud:video.hideHud && !error && !wake,force,label,
      shortLabel,toast:feedback,retryKey:usingPad ? null : keys.name('video')}
  }
  function update(reply) {
    if (reply.sequence<latest) return
    latest=reply.sequence
    if (reply.status.speed!==status.speed) flash(reply.status.speed+'×')
    status=reply.status
    audio=reply.audio
    if (reply.settings) {
      settings=reply.settings
      changed(settings)
      keys=bindings(settings)
    }
  }
  async function draw(usingPad) {
    if (focus.status().owner!=='play' || !focus.status().focused || focus.status().tiny) return
    const epoch=focus.status().epoch
    const result=await frames.pull({...picture(usingPad),epoch,observe:update})
    if (result.submitted && epoch===focus.status().epoch && frames.isCurrentPicture(result)) {
      force=false
      videoRetryPending=false
      output=result
      focus.presented(epoch)
    }
    return result
  }
  async function preferences(command) {
    const reply=await controls.preferences(command)
    update(reply)
    return settings
  }
  async function slots(command) {
    const reply=await controls.slots(command)
    update(reply)
    if (reply.result.status==='completed') {
      frames.invalidate()
      force=true
    }
    return reply.result
  }
  const failedVideo = () => !videoRetryPending && settings.requested?.video!=='blocks' &&
    output?.protocol==='blocks' && !!output.reason
  const canRetryAudio = () => audio.failed && status.reasons.includes('menu') && !status.reasons.includes('storage')
  async function retryAudio() {
    if (!canRetryAudio()) return
    const reply=await controls.input('retry-audio')
    update(reply)
    if (reply.saves?.failed) return {kind:'recovery',report:reply.saves.recovery}
    return pause('Audio will retry when you resume.')
  }
  async function pause(notice) {
    const shot=await controls.picture(pane.epoch)
    const frame={...shot.result,id:frames.id(shot.sequence)}
    return openPause({title,system:info?.system,speeds:info?.speeds,focus,frame,
      retryAudio:canRetryAudio(),
      retryVideo:failedVideo(),activeMs:status.activeMs,legacy:pane.source!=='kitty',
      warning:notice ?? warning({paused:true}),padWarning:notice ?? warning({paused:true,usingPad:true}),snapshots})
  }
  function resize(next) {
    pane=next
    focus.keyboard(pane.source,controls.now())
    frames.bind(pane.epoch)
    force=true
  }
  async function dispatch(command,at) {
    if (!command) return
    if (!['key','event'].includes(command.type)) return command
    const {data}=command
    const leaving=command.type==='key' && data.action==='detach'
    if (leaving && status.reasons.some(reason=>['present','storage','switch','shutdown','restore','blur'].includes(reason))) {
      focus.cancelExit()
      return
    }
    if (!snapshots && command.type==='key' && data.action==='detach') {
      update(await controls.input('event',{type:'menu'},at))
      frames.invalidate()
      return leaveDecision(()=>({kind:'leave'}),pause)
    }
    // A Blocks fallback advertises G as Retry. Keep that gesture separate
    // from cycling the user's preferred renderer, even across slow probes.
    const retry=command.type==='key' && data.action==='video' &&
      failedVideo()
    const reply=await controls.input(command.type,retry?{...data,retry}:data,at)
    if (leaving && reply.result !== 'detach') focus.cancelExit()
    update(reply)
    if (reply.saves?.failed) return {kind:'recovery',report:reply.saves.recovery}
    if (reply.result==='menu' || data.type==='menu') {
      frames.invalidate()
      return pause(data.type==='menu' ? 'Controller disconnected. Choose Resume to continue.' : undefined)
    }
    if (reply.result==='detach') return {kind:'detach'}
    if (reply.result==='consumed' || ['back','resume'].includes(data.type)) {
      if (!status.paused) flash('Resumed')
      if (data.type) resize(pane)
      force=true
      return {kind:'play'}
    }
    if (command.type==='event') { force=true; return {kind:'play'} }
    if (reply.result==='control' && data.down && !data.repeated) {
      const values=settings.requested
      switch(data.action) {
        case 'smooth': flash(values.video!=='sharp'?'Sharp only':values.smooth?'Smooth on':'Smooth off'); break
        case 'video': flash(retry?'Retry video':settings.source.video==='flags'?'Fixed by flag':values.video); break
        case 'layout': flash(values.layout); break
        case 'statusRow': flash(values.statusRow?'Status on':'Status off'); break
        default:
          if (settings.audioLimits?.muted) flash('Muted in All games')
          else if (settings.audioLimits?.volume === 0) flash('All games volume is 0%')
          else if (data.action==='louder' && audio.volume===settings.audioLimits?.volume && audio.volume<100)
            flash('All games limit '+audio.volume+'%')
          else flash(audio.muted || !audio.volume?'Muted':'Volume '+audio.volume+'%')
      }
      force=true
      return {kind:retry?'retry-video':'play'}
    }
  }
  function input(event,at=controls.now()) {
    return dispatch(focus.route(event,at),at)
  }
  return {input,dispatch,focus,draw,picture,resize,update,preferences,slots,pause,
    info,retryAudio,
    retryVideo() { videoRetryPending=true; force=true; return pause('Graphics will retry when you resume.') },
    resume:()=>dispatch(focus.resume()),get output(){return output},get settings(){return settings},
    get status(){return status},get audio(){return audio},get title(){return title}}
}
