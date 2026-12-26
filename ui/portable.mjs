import {menu} from './menu.mjs'
import {pathField,decision} from './decision.mjs'

function describe(data,size) {
  const {game,cartridge,clock}=data
  return game.system.toUpperCase()+' '+game.digest.slice(0,12)+' · '+cartridge+' · '+size+
    ' bytes · Clock '+(clock==='none'?'none':'included')
}

export function portableMenu({play,state,run,back}) {
  const here=play.title+' (paused)'
  const items=[{id:'checkpoint',label:'Back up checkpoint'}]
  if (state.portable) items.push({id:'cartridge',label:'Export in-game save'},
    {id:'import',label:'Import in-game save'})
  const message=state.portable?'Use a verified Tames folder. Raw saves have no game identity.':
    state.clock!=='none'?'This clock needs a complete checkpoint. In-game copies are disabled.':
      'This game has no verified portable cartridge memory.'
  function save(kind) {
    return pathField({title:'Choose a new folder',description:'Save a verified copy outside the game data folder.',
      cancel:back,submit:destination=>decision({title:kind==='checkpoint'?'Back up checkpoint':'Export in-game save',
        consequence:'From '+here+' to '+destination+'. '+kind+' · '+
          describe(state,kind==='cartridge'?state.size:state.bytes)+'. Existing files are never replaced.',
        label:'Save a copy',cancel:back,accept:()=>run({action:'export',destination,kind,confirmed:'export'})})})
  }
  function load() {
    return pathField({title:'Open a Tames cartridge folder',cancel:back,
      async submit(source){
        const evidence=await play.slots({action:'inspect',source,revision:state.revision})
        if (!evidence.header) throw Error('Choose a matching verified cartridge folder.')
        const {header}=evidence
        const summary='From '+source+' to '+here+'. Cartridge · '+describe(header,header.size)+'.'
        return pathField({title:'Choose a new backup folder',description:summary,cancel:back,
          submit:destination=>decision({title:'Check the in-game save',label:'Back up and test',
            consequence:summary+' Copy current progress to '+destination+' before testing. Keep the current game paused.',
            cancel:back,async accept(){
              const trial=await run({action:'trial',source,destination,hash:header.ref.hash})
              if (!trial.verified) return trial
              return decision({title:'Replace current progress',label:'Use in-game save',
                consequence:summary+' '+trial.explanation,
                cancel:()=>run({action:'cancel'}),accept:()=>run({action:'adopt',confirmed:'adopt'})})
            }})})
      }})
  }
  return menu('portable',{title:'Portable saves',description:message,items,hint:'Enter Choose    Esc Back'},
    {back:'slots',select:item=>item.id==='import'?load():save(item.id)})
}
