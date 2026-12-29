import {menu} from '../menu.mjs'

function blocked(title, warning, back = 'home') {
  return menu('blocked', {mode:'form', title, warning,
    items:[{id:back, label:'Back'}], hint:'Enter or Esc Back'}, {back})
}

// Candidate pages use only known outcomes. Probe output and exception text
// can contain private paths or terminal commands.
export function createMenuGuidance(repairEmulator) {
  function emulator(status, system) {
    if (status === 'unsupported') return 'This console is unavailable. Choose a supported console.'
    const name = system ? system.toUpperCase() + ' ' : ''
    const problem = status === 'missing' ? 'The ' + name + 'emulator is missing.'
      : status === 'incompatible' ? 'The ' + name + 'emulator is incompatible.'
      : 'The ' + name + 'emulator is unavailable.'
    return problem + ' ' + repairEmulator(system)
  }

  return {
    emulator,
    catalog: 'Cannot read the library. Choose Repair library to try a verified copy.',
    older: 'Could not check older saves. Keep the originals and reopen the library to retry.',
    review: 'Some older saves need recovery. Select the affected game to review its saves.',
    missing: 'That game is no longer available. Choose a visible game or add it again.',
    repair(code) {
      if (code === 'EBUSY') return 'The library is busy in another terminal. Wait for it to finish, then retry.'
      return 'Could not install a verified library copy. Keep the originals and check folder permissions before retrying.'
    },
    launch(report, back) {
      if (report?.status === 'controls') return blocked('Cannot start game',report.message,back)
      return blocked('Cannot start game', report ? emulator(report.status, report.system) :
        'The first picture could not be displayed. Check the terminal size and retry.', back)
    },
    settings(back) {
      return blocked('Cannot open settings', 'Check the settings folder permissions and try again.', back)
    },
    recovery(reason, live) {
      if (reason === 'setup') return repairEmulator()
      if (reason === 'incompatible') return 'Open this save with the version of Tames that created it.'
      if (live && (reason === 'save-failed' || reason === 'uncertain'))
        return 'Check free space and save folder permissions, then retry or save a copy elsewhere.'
      if (reason === 'uncertain') return 'Keep the original files and retry before playing.'
      if (['missing-checkpoint','damaged-checkpoint','damaged-index'].includes(reason))
        return 'Keep the original files. Make a copy before trying to restore progress.'
    }
  }
}

export function setupMenu({report, back='home'}) {
  const names = {build:'GBA emulator',storage:'Save folder',graphics:'Graphics',pixels:'Pane pixels',
    focus:'Focus tracking',releases:'Key releases',audio:process.platform === 'linux' ? 'System audio' : 'Mac audio'}
  const items = Object.entries(names).map(([id,label]) => {
    const value = report[id]
    const action = value.status === 'measured' ? value.width+' × '+value.height : value.status
    const detail = value.fix || (id === 'build' ? value.adapter+' · '+value.revision+' · ABI '+value.abi :
      id === 'storage' ? value.location : '')
    return {id,label,action,detail}
  })
  const page = menu('setup',{title:'Check setup',items,
    hint:'↑ ↓ Details    Enter Retry checks    Esc Back',shortHint:'Enter Retry  Esc Back'},{
    back, select:()=>({kind:'retry-setup'}),decorate:item=>({description:item.detail || item.label+' · '+item.action})
  })
  return Object.assign(page,{report})
}
