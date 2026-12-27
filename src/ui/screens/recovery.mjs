import {menu} from '../menu.mjs'
import {decision} from '../decision.mjs'

const date=ms=>new Date(ms).toLocaleString()

export function slotRecoveryMenu({slot, actions, pathField, refresh}) {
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
      {id:'back',label:'Back'}]}, {back:'slots', select({id}) {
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
