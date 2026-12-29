import {menu} from '../menu.mjs'
import {candidatePortable} from './portable.mjs'
import {decision} from '../decision.mjs'

const date=ms=>new Date(ms).toLocaleString()

export function slotRecoveryMenu({slot, actions, pathField, refresh, back = 'slots'}) {
  const title = 'Recover Slot ' + slot.number
  const run = async action => {
    try { await action() }
    catch { return refresh('Could not confirm recovery. Keep all copies and inspect the slot again.') }
    return refresh()
  }
  const page = () => menu('recovery', {title,
    description:'Choose a full checkpoint matching this save. Your automatic position stays in place.',
    items:[{id:'repair',label:'Repair from checkpoint'}, slot.locked ?
      {id:'unlock',label:'Unlock slot'} : {id:'archive',label:'Back up and clear slot'},
      {id:'back',label:'Back'}]}, {back, select({id}) {
    if (id === 'back') return refresh()
    if (id === 'unlock') return decision({title,label:'Unlock slot',cancel:page,
      consequence:'Unlock Slot ' + slot.number + ' for recovery? This keeps the save in place.',
      accept:() => run(actions.unlock)})
    if (id === 'repair') return pathField({title,description:'Enter the full checkpoint folder.',
      cancel:page,submit:source => run(() => actions.repair(source))})
    return pathField({title:'Choose a new backup folder',cancel:page,
      description:'Preserve the remaining files before deciding whether to clear the slot.',
      submit:async destination => {
        const copy = await actions.archive(destination)
        return decision({title,label:'Clear Slot ' + slot.number,
          consequence:'Remaining files verified at ' + copy.report.destination +
            '. This archive preserves evidence only. Clear just Slot ' + slot.number + '?',
          cancel:() => { copy.cancel(); return page() },accept:() => run(copy.clear)})
      }})
  }})
  return page()
}

const labels={inspect:'Inspect saves',copy:'Save a copy',retry:'Retry',setup:'Check setup',
  'restore-earlier':'Restore earlier checkpoint',trial:'Check in-game save',cancel:'Cancel',
  'resume-1x':'Return to play at 1×','confirm-exit':'Exit without saving',repair:'Repair library',
  locate:'Locate game',home:'Home',resume:'Resume'}
function details(report,info) {
  const lines=[report.explanation]
  if (report.requiredBuild) {
    const {adapter,revision,abi,serialization}=report.requiredBuild
    lines.push('Requires '+adapter+' '+revision+' ABI '+abi+' state '+serialization+'.')
  }
  if (report.earlier && info?.earlier) {
    const {capturedAt,lossMs}=report.earlier
    lines.push('Checkpoint from '+date(capturedAt)+'. '+(lossMs==null?'Lost time unknown.':
      'Up to '+Math.ceil(lossMs/1000)+' seconds between saves.'))
  }
  return lines.join(' ')
}

// Only the locked owner supplies choices. Keep the full selection out of
// the view model and return it unchanged with the player's confirmation.
export function candidateRecoveryMenu({entry, owner, back = 'library', close:release, pathField}) {
  let active, closing
  function close() {
    closing ??= Promise.resolve(active).catch(() => {}).then(release)
    return closing
  }
  async function leave(kind = back, extra) {
    await close()
    return {kind, entry, ...extra}
  }
  async function run(action, review) {
    if (active || closing) return
    let result
    try {
      active = Promise.resolve().then(action)
      result = await active
    } catch {
      return page('Could not confirm recovery. Keep all copies and inspect again.')
    } finally { active = undefined }
    if (review) return review(result)
    if (result.status === 'copied') return page(result.explanation ?? 'Copy verified at ' + result.destination + '.')
    if (result.outcome === 'completed')
      return leave('retry', {recovered:true, backup:result.backup, ref:result.ref})
    return page(result.outcome === 'rolled-back' ? 'The original position was kept.' :
      'Recovery is unconfirmed. Keep both copies.')
  }
  function inspect(report, count) {
    const {system, digest} = entry.game
    const view = menu('inspect', {title:'Inspect saves', requireDescription:true,
      description:'Game ' + system + ' ' + digest.slice(0,12) + '. ' + details(report) +
        ' ' + count + (count === 1 ? ' verified position.' : ' verified positions.'),
      items:[{id:'back', label:'Back'}], hint:'Esc Back'}, {select:() => page()})
    const handle = view.handle
    view.handle = command => command?.type === 'cancel' ? page() : handle(command)
    return view
  }
  function backupField(choice, label) {
    return pathField({title:'Choose a new backup folder', cancel:() => page(),
      description:'Enter a new path outside the save folder.',
      submit(destination) {
        if (active || closing) return
        if (choice) return decision({title:'Restore this position?', label:'Restore position',
          consequence:label + '. Back up the current files to ' + destination +
            ' and make this the automatic position? Later progress may be lost.',
          cancel:() => page(),
          accept:() => run(() => owner.restore({choice, destination, confirmed:'restore-earlier'}))})
        owner.backup(destination)
        return page('File bytes copied and checked. Playability is unverified.')
      }})
  }
  function page(warning) {
    const {report, choices, pending, portable} = owner.inspect()
    const trusted = report.reason !== 'lost-indexes'
    const offline = portable?.exportOnly === true || entry.path === null || (portable && !entry.path) ||
      ['missing-game','wrong-game','setup','disabled','busy'].includes(report.reason)
    const available = trusted && !offline && pending === false ? choices : []
    const items = [{id:'cancel', label:'Cancel'}]
    if (trusted && !offline && pending === true) items.push({id:'retry', label:'Retry saving this choice'})
    else {
      for (const [i, choice] of available.entries()) items.push({id:'position-' + i,
        label:(i + 1) + '. ' + date(choice.capturedAt) + ' · Frame ' + choice.frameNumber +
          ' · ' + choice.fingerprint.slice(0,8)})
      if (offline) {
        if (trusted && portable?.exportOnly === true && portable.canTravel === true &&
            !['disabled','busy'].includes(report.reason))
          items.push({id:'cartridge',label:'Export in-game save'})
      } else if (trusted && portable) {
        items.push(portable.orphan ? {id:'adopt',label:'Adopt save'} :
          {id:'checkpoint',label:'Back up complete checkpoint'})
        if (portable.canTravel) {
          items.push({id:'cartridge',label:'Export in-game save'})
          if (!portable.orphan) items.push({id:'import',label:'Import in-game save'})
        }
      }
      items.push({id:'inspect', label:labels.inspect}, {id:'copy', label:labels.copy})
    }
    const description = details(report) + (available.length ? ' Choose a verified position.' : '') +
      (offline ? '' : portable?.orphan ? ' Test a copy of the surviving in-game save before adopting it.' :
        portable && portable.clock !== 'none' ? ' Clock data requires a complete checkpoint.' : '')
    const view = menu('recovery', {title:'Recover progress', warning, items,
      description, requireDescription:true, hint:'Enter Choose    Esc Cancel'},
      {select({id, label}, index) {
        if (id === 'cancel') return leave()
        if (id === 'retry' && trusted && pending) return run(() => owner.retry())
        if (id === 'inspect') return inspect(report, available.length)
        if (id === 'copy') return backupField()
        if (available[index - 1]) return backupField(available[index - 1], label)
        if (trusted && portable)
          return candidatePortable({action:id,choice:portable,owner,run,back:page,pathField})
      }})
    const handle = view.handle
    return Object.assign(view, {owner:'recovery', close, handle(command) {
      if (active || closing) return
      return command?.type === 'cancel' ? leave() : handle(command)
    }})
  }
  return page()
}

export function recoveryMenu({entry, report, info, back, inspectOnly, close, live,
  actions:offline, advice, pathField}) {
  let message
  const leave=async(kind,extra)=>{ await close(); return {kind,entry,...extra} }
  const canRestore=entry?.path && !inspectOnly && info?.earlier && report===info.report
  const canTry=entry?.path && !inspectOnly && info?.cartridge?.eligible && report===info.report
  function page() {
    let actions=report.actions.map(action=>action==='check-setup'?'setup':action)
    if (advice) actions=actions.filter(id=>id!=='setup')
    if (!live) {
      actions=actions.filter(id=>!['start','resume-1x','confirm-exit','restore-earlier'].includes(id) &&
        (id!=='copy'||offline))
      if (canRestore) actions.unshift('restore-earlier')
      if (canTry) actions.push('trial')
      if (info) actions.push('inspect','copy')
      if (report.reason==='conflict') actions.push('retry','repair')
      actions.push('cancel')
    }
    const items=[...new Set(actions)].map(id=>({id,label:labels[id]}))
    const description=[details(report,info),advice?.(report.reason,!!live)].filter(Boolean).join(' ')
    const view=menu('recovery',{title:'Recovery',warning:message,description,requireDescription:true,
      items,failed:!!live,playing:!!live,hint:live?'Enter Choose    Game paused':'Enter Choose    Esc Cancel'},
      {select:item=>act(item.id)})
    const handle=view.handle
    return Object.assign(view,{owner:'recovery',close,handle(command){
      if (command?.type==='cancel') return live?undefined:leave(back)
      return handle(command)
    }})
  }
  function inspect() {
    const cart=info.cartridge
    const lines=['Game '+entry.game.system+' '+entry.game.digest.slice(0,12),
      'Index '+info.indexes[0]+' · Previous '+info.indexes[1],
      cart?'In-game save · '+cart.type+' · '+cart.size+' bytes · Clock '+cart.clock+' · '+date(cart.capturedAt):
        'Cartridge identity, type, size or clock unknown.']
    const view=menu('inspect',{title:'Inspect saves',description:lines.join('. '),requireDescription:true,
      items:[{id:'back',label:'Back'}],hint:'Esc Back'},{select:page})
    const handle=view.handle
    view.handle=command=>command?.type==='cancel'?page():handle(command)
    return view
  }
  async function run(action,destination) {
    if (live) {
      const response=await live.recover(action,destination)
      if (action==='copy') { message='Copy verified. The current game stays paused.'; return page() }
      return {kind:action==='confirm-exit'?'discarded':response.saves.closed?'detach':'recovered',response}
    }
    if (action==='copy') {
      await offline.copy(destination)
      message='File bytes copied and checked. Playability is unverified.'
      return page()
    }
    if (action==='trial') {
      const trial=await offline.trial(destination)
      if (!trial.verified) { message='Cartridge could not be verified. Original progress kept.'; return page() }
      const {type,size,clock,capturedAt}=info.cartridge
      return decision({title:'Use in-game save',label:'Use in-game save',
        consequence:entry.game.system+' '+entry.game.digest.slice(0,12)+' · '+type+' · '+size+
          ' bytes · Clock '+clock+' · '+date(capturedAt)+'. '+trial.explanation,
        accept:()=>guarded('adopt'),cancel:async()=>{await offline.cancel();return page()}})
    }
    const result=await (action==='adopt'?offline.adopt():offline.restore(destination))
    if (result.outcome!=='completed') throw Error('Recovery incomplete.')
    return leave('retry',{recovered:true,ref:result.ref})
  }
  async function guarded(action,destination) {
    try { return await run(action,destination) }
    catch {
      message='Could not confirm this action. Keep all copies and inspect again.'
      if (live) {
        const status=await live.status()
        report=status.saves.recovery ?? report
      }
      return page()
    }
  }
  function act(action) {
    message=undefined
    const explain=details(report,info)
    if (action==='inspect') return inspect()
    if (action==='confirm-exit') return decision({title:'Leave without saving',
      consequence:explain+' Exit now and lose the unsaved position?',label:'Exit without saving',
      accept:()=>guarded(action),cancel:page})
    if (['copy','restore-earlier','trial'].includes(action)) return pathField({
      title:'Choose a new backup folder',description:'Enter a new path outside the save folder.',cancel:page,
      submit:destination=>{
        if (action==='restore-earlier') return decision({title:'Restore checkpoint',
          consequence:explain+' Back up the surviving files and resume this earlier position?',
          label:'Restore checkpoint',accept:()=>guarded(action,destination),cancel:page})
        return run(action,destination)
      }})
    if (live) return guarded(action)
    return leave(action==='cancel'?back:action==='resume'?'retry':action)
  }
  return page()
}
