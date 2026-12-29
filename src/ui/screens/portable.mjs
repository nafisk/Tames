import {menu} from '../menu.mjs'
import {decision} from '../decision.mjs'

function describe(data,size) {
  const {game,cartridge,clock}=data
  return game.system.toUpperCase()+' '+game.digest.slice(0,12)+' · '+cartridge+' · '+size+
    ' bytes · Clock '+(clock==='none'?'none':'included')
}

export function olderGamesBackup({playing,pathField,copy}) {
  const title = 'Back up older games'
  const back = () => ({kind:'settings'})
  const busy = 'Save and return Home before backing up older games.'
  function result(warning) {
    return menu('backup',{title,warning,items:[{id:'settings',label:'Back to Settings'}]},
      {back:'settings'})
  }
  if (playing) return result(busy)
  return pathField({title,description:'Choose a new folder for GB and GBC. Linked originals stay in place.',
    cancel:back,submit:destination => decision({title,label:'Save a copy',cancel:back,
      consequence:'Copy GB and GBC games, settings and saves to ' + destination + ' for Tames v0.1.0?',
      accept() {
        try {
          const saved = copy(destination)
          if (saved.verified) return result('Backup saved. Open only the new folder in Tames v0.1.0.')
          const links = saved.missingLinks
          const reason = links.length ? 'Missing linked original (' + links.length + ') ' + links[0] :
            saved.missingRoms.length ? 'Missing game files.' : 'Incomplete settings.'
          return result('Unverified copy. Saves retained. ' + reason)
        } catch (error) {
          if (error.code === 'EBUSY' || error.owner) return result(busy)
          if (error.destination) return result('Unverified copy. Keep the original and check the new folder.')
          return result('Backup failed. Check the original files and choose a new folder outside Tames storage.')
        }
      }})})
}

export function candidatePortable({action, choice, owner, run, back, pathField}) {
  const cancel = () => back()
  const here = 'automatic save for ' + choice.game.system.toUpperCase() + ' ' + choice.game.digest.slice(0,12)
  if (action === 'checkpoint' || action === 'cartridge') {
    const full = action === 'checkpoint'
    return pathField({title:'Choose a new folder',cancel,submit:destination => decision({
      title:full ? 'Back up complete checkpoint' : 'Export in-game save',label:'Save a copy',cancel,
      consequence:'From ' + here + ' to ' + destination + '. ' + describe(choice,full ? choice.bytes : choice.size) +
        (full ? ' across saved payloads.' : '.') + ' Existing files stay in place.',
      accept:() => run(() => owner.exportSave({choice,destination,kind:action,confirmed:'export'}))
    })})
  }
  function backup(input) {
    const data = input?.header ?? choice
    const summary = 'From ' + (input?.source ?? 'the surviving cartridge') + ' to ' + here + '. ' +
      describe(data,data.size) + ' · ' + new Date(data.capturedAt).toLocaleString() + '.'
    return pathField({title:'Choose a new backup folder',description:summary,cancel,
      submit:destination => decision({title:'Check in-game save',label:'Back up and test',cancel,
        consequence:summary + ' Back up both sources to ' + destination + ' and test a copy?',
        accept:() => run(() => owner.prepare({choice,input,destination,confirmed:'trial'}), proof => {
          if (!proof.verified) return back('The cartridge could not be verified. Keep the backup.')
          return decision({title:'Use in-game save?',label:'Use in-game save',
            consequence:summary + ' ' + proof.explanation + ' Backup verified at ' + proof.backup + '.',
            cancel:() => { owner.cancel(); return back() },
            accept:() => run(() => owner.adopt('adopt'))})
        })
      })})
  }
  if (action === 'adopt') return backup()
  return pathField({title:'Open a Tames cartridge folder',cancel,submit(source) {
    const input = owner.incoming(choice,source)
    if (input.verified) return backup(input)
    return pathField({title:'Choose a new backup folder',cancel,
      description:'Unknown game, format or clock. Only copying or cancelling is safe.',
      submit:destination => decision({title:'Back up unverified files',label:'Save a copy',cancel,
        consequence:'Copy ' + source + ' to ' + destination + '? Playability is unknown.',
        accept:() => run(() => owner.copyUnknown({source,destination,confirmed:'copy'}))})})
  }})
}

export function portableMenu({play,state,run,back,pathField}) {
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
            cancel:back,accept:()=>run({action:'trial',source,destination,hash:header.ref.hash},trial=>
              decision({title:'Replace current progress',label:'Use in-game save',
                consequence:summary+' '+trial.explanation,
                cancel:()=>run({action:'cancel'}),accept:()=>run({action:'adopt',confirmed:'adopt'})}))
          })})
      }})
  }
  return menu('portable',{title:'Portable saves',description:message,items,hint:'Enter Choose    Esc Back'},
    {back:'slots',select:item=>item.id==='import'?load():save(item.id)})
}
