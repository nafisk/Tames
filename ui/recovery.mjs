import {home} from '../src/data/session.mjs'
import {recoveryOwner} from '../src/app/recovery.mjs'
import {openFailure,recoveryFailure} from '../src/data/storage/recovery.mjs'
import {menu} from './menu.mjs'
import {decision,pathField} from './decision.mjs'

const date=ms=>new Date(ms).toLocaleString()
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

// Only a live save failure may send a recover command to the player.
// Offline recovery holds its own lock until the page leaves the stack.
export async function recoveryMenu({root=home,entry,report,runner,back='library',inspectOnly=false,
  open=recoveryOwner}={}) {
  let owner,info,message
  if (!runner && entry?.game && !['busy','no-history','missing-game','setup'].includes(report?.reason)) {
    try {
      owner=open(root,entry,{inspectOnly})
      info=await owner.ready
      if (info.report.reason==='new') report??=recoveryFailure(entry.legacy?'conflict':'missing-checkpoint')
      else if (info.report.reason==='lost-indexes' ||
          !['wrong-game','memory-mismatch','conflict','unverified-cartridge'].includes(report?.reason)) report=info.report
    } catch(error) {
      owner=undefined
      report=error.code==='EBUSY'?openFailure(error):recoveryFailure('uncertain')
    }
  }
  report??=recoveryFailure('missing-checkpoint')
  const close=async()=>{ await owner?.close(); owner=undefined }
  const leave=async(kind,extra)=>{ await close(); return {kind,entry,...extra} }
  const live=!!runner
  const canRestore=entry?.path && !inspectOnly && info?.earlier && report===info.report
  const canTry=entry?.path && !inspectOnly && info?.cartridge?.eligible && report===info.report
  function page() {
    let actions=report.actions.map(action=>action==='check-setup'?'setup':action)
    if (!live) {
      actions=actions.filter(id=>!['start','resume-1x','confirm-exit','restore-earlier'].includes(id) &&
        (id!=='copy'||owner))
      if (canRestore) actions.unshift('restore-earlier')
      if (canTry) actions.push('trial')
      if (info) actions.push('inspect','copy')
      if (report.reason==='conflict') actions.push('retry','repair')
      actions.push('cancel')
    }
    const items=[...new Set(actions)].map(id=>({id,label:labels[id]}))
    const view=menu('recovery',{title:'Recovery',warning:message,description:details(report,info),requireDescription:true,
      items,failed:live,playing:live,hint:live?'Enter Choose    Game paused':'Enter Choose    Esc Cancel'},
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
      const response=await runner.request('recover',{action,destination,confirmed:action==='confirm-exit'})
      if (action==='copy') { message='Copy verified. The current game stays paused.'; return page() }
      return {kind:action==='confirm-exit'?'discarded':response.saves.closed?'detach':'recovered',response}
    }
    if (action==='copy') {
      await owner.request('copy',{destination})
      message='File bytes copied and checked. Playability is unverified.'
      return page()
    }
    if (action==='trial') {
      const trial=await owner.request('trial',{destination})
      if (!trial.verified) { message='Cartridge could not be verified. Original progress kept.'; return page() }
      const {type,size,clock,capturedAt}=info.cartridge
      return decision({title:'Use in-game save',label:'Use in-game save',
        consequence:entry.game.system+' '+entry.game.digest.slice(0,12)+' · '+type+' · '+size+
          ' bytes · Clock '+clock+' · '+date(capturedAt)+'. '+trial.explanation,
        accept:()=>guarded('adopt'),cancel:async()=>{await owner.request('cancel');return page()}})
    }
    const result=await owner.request(action==='adopt'?'adopt':'restore',{destination,confirmed:action})
    if (result.outcome!=='completed') throw Error('Recovery incomplete.')
    return leave('retry',{recovered:true,ref:result.ref})
  }
  async function guarded(action,destination) {
    try { return await run(action,destination) }
    catch {
      message='Could not confirm this action. Keep all copies and inspect again.'
      if (live) {
        const status=await runner.request('status')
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
