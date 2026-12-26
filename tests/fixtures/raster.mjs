// Exercise the production OpenTUI writer using a known, static test card.
import {openMeasuredTerminal} from '../../src/terminal/session.mjs'

const card=process.argv[2]
const pixels=Uint32Array.from({length:240*160},(_,i)=>{
  if (card==='sixel') return [0xffef372a,0xff0dec72,0xff1524ea,0xffefaa05][i%240>>6]
  if (card==='smooth') return i%240<=Math.floor(i/240)?0xff03a0e5:0xfffbaca0
  return 0xff000000 | (i*7919 & 0xffffff)
})
const frame={width:240,height:160,aspect:1.5,pixels}
const owner=await openMeasuredTerminal({onInput(){}})
const pane=await owner.measured
const result=await owner.view.request('frame',{pane,frame,frameNumber:1,kind:'first',force:true,
  video:card==='fast'?'Fast':'Sharp',smooth:card==='smooth',layout:card==='integer'?'Integer':'Fill'})
if (!result.submitted) throw Error('No picture')
if (!(await owner.close()).clean) process.exitCode=1
