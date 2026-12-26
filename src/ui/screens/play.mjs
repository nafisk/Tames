import {basename,extname} from 'node:path'
import {videoOptions} from '../../app/launch.mjs'
import {bindings} from '../controls/bindings.mjs'
import {inputFocus} from '../controls/focus.mjs'
import {pauseMenu,leaveDecision} from './pause.mjs'
import {capability} from '../../systems/adapter.mjs'

const titleOf=game=>game.entry?.title || (game.demo?'Tames demo':
  game.path?basename(game.path,extname(game.path)):'Game')

export function playSession(game,{pane,now=()=>performance.now()}={}) {
  const {runner,delivery,first}=game
  let {settings}=game
  let keys=bindings(settings),status=first.status,audio=first.audio,output=first.picture
  let note,until=0,latest=0,force=true
  const title=titleOf(game)
  const snapshots=capability(runner.ready.info,'detach').enabled
  const exit=snapshots?'Detach':'Leave'
  const focus=inputFocus({source:pane.source,wake:status.reasons.includes('wake'),
    profile:runner.ready.info.buttons?runner.ready.info:undefined,resolve:key=>keys.resolve(key)})
  focus.presented(focus.status().epoch)
  function flash(text,duration=1400) { note=text; until=now()+duration }
  if (runner.ready.resumed) flash('Resumed')
  function warning() {
    const warnings=[]
    if (status.reasons.includes('storage')) warnings.push('Save failed')
    if (audio.failed) warnings.push('Audio off · '+keys.name('mute')+' Retry')
    if (settings.temporaryOnly) warnings.push('Temporary settings · '+settings.errors[0].field)
    if (game.warning) warnings.push(game.warning)
    return warnings.join(' · ')
  }
  function picture() {
    const video=videoOptions(settings,pane)
    const help=keys.hint('play',exit)
    const wake=status.reasons.includes('wake')
    const error=warning()
    const feedback=now()<until?note:status.speed===4?'4×':''
    const sign=wake?'Press a key to resume':feedback
    const label=[error,sign,video.video==='Blocks'?'Blocks':'',help,title].filter(Boolean).join('   ')
    const shortLabel=[error,sign,video.video==='Blocks'?'Blocks':'','Esc Pause',keys.name('detach').split(' / ')[0]+' '+exit]
      .filter(Boolean).join('  ')
    return {...video,hideHud:video.hideHud && !error && !wake,force,label,
      shortLabel,toast:feedback,retryKey:keys.name('video')}
  }
  function update(reply) {
    if (reply.sequence<latest) return
    latest=reply.sequence
    if (reply.status.speed!==status.speed) flash(reply.status.speed+'×')
    status=reply.status
    audio=reply.audio
    if (reply.settings) {
      settings=reply.settings
      game.settings=settings
      keys=bindings(settings)
    }
  }
  async function draw() {
    if (focus.status().owner!=='play' || !focus.status().focused || focus.status().tiny) return
    const epoch=focus.status().epoch
    const result=await delivery.pull(runner,{...picture(),observe:update})
    if (result.submitted && epoch===focus.status().epoch) {
      force=false
      output=result
      focus.presented(epoch)
    }
    return result
  }
  async function preferences(command) {
    const reply=await runner.request('settings',command)
    update(reply)
    return settings
  }
  async function slots(command) {
    const reply=await runner.request('slots',command)
    update(reply)
    if (reply.result.status==='completed') {
      delivery.invalidate()
      force=true
    }
    return reply.result
  }
  async function pause() {
    const shot=await runner.request('picture',{geometry:pane.epoch})
    const frame={...shot.result,id:runner.ready.session+'-'+shot.sequence}
    return pauseMenu({title,focus,frame,activeMs:status.activeMs,legacy:pane.source!=='kitty',
      warning:warning(),snapshots})
  }
  function resize(next) {
    pane=next
    focus.keyboard(pane.source,runner.now())
    delivery.bind({session:runner.ready.session,branch:runner.ready.branch,geometry:pane.epoch})
    force=true
  }
  async function dispatch(command,at) {
    if (!command) return
    if (!['key','event'].includes(command.type)) return command
    const {data}=command
    if (!snapshots && command.type==='key' && data.action==='detach') {
      update(await runner.request('event',{type:'menu'},at))
      delivery.invalidate()
      return leaveDecision(()=>({kind:'leave'}),pause)
    }
    // A Blocks fallback advertises G as Retry. Keep that gesture separate
    // from cycling the user's preferred renderer, even across slow probes.
    const retry=command.type==='key' && data.action==='video' &&
      output.protocol==='blocks' && !!output.reason
    const reply=await runner.request(command.type,retry?{...data,retry}:data,at)
    update(reply)
    if (reply.saves?.failed) return {kind:'recovery',report:reply.saves.recovery}
    if (reply.result==='menu') {
      delivery.invalidate()
      return pause()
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
        default: flash(audio.muted || !audio.volume?'Muted':'Volume '+audio.volume+'%')
      }
      force=true
      return {kind:retry?'retry-video':'play'}
    }
  }
  function input(event,at=runner.now()) {
    return dispatch(focus.route(event,at),at)
  }
  return {input,dispatch,focus,draw,picture,resize,update,preferences,slots,pause,
    info:runner.ready.info,
    resume:()=>dispatch(focus.resume()),get output(){return output},get settings(){return settings},
    get status(){return status},get audio(){return audio},get title(){return title}}
}
