// Display order only. The host supplies the supported profiles independently.
const drawings = [
  ['gba','Game Boy Advance'], ['gbc','Game Boy Color'], ['gb','Game Boy'],
  ['snes','SNES'], ['nes','NES'], ['genesis','Genesis/Mega Drive'],
  ['mastersystem','Master System'], ['gamegear','Game Gear'], ['nds','Nintendo DS'],
  ['ps1','PlayStation 1'], ['psp','PSP'], ['n64','Nintendo 64'], ['dreamcast','Dreamcast'],
  ['gamecube','GameCube'], ['ps2','PlayStation 2'], ['n3ds','Nintendo 3DS'], ['wii','Wii']
]

export function consoleMenu({selectedSystem = 'gba', back = 'home', pane, gbaCount, profiles}) {
  const available = profiles ?? new Map([['gba',{count:gbaCount}]])
  const items = (profiles ? drawings : drawings.slice(0,3)).map(([id,label]) => {
    const profile = available.get(id)
    const action = !profile ? 'Coming soon' : profile.repair ? 'Unavailable'
      : profile.count + (profile.count === 1 ? ' game' : ' games')
    return {id,label,art:id,disabled:!profile || !!profile.repair,action}
  })

  let index = Math.max(0, items.findIndex(item => item.id === selectedSystem))
  const fallback = items.find(item => !item.disabled)?.id ?? 'gba'
  const initial = items[index].disabled ? fallback : items[index].id
  if (profiles && !available.has(items[index].id)) index = Math.max(0, items.findIndex(item => !item.disabled))
  let notice = '', top = 0
  // Let layout() decide graphical deck vs stacked fallback from live dimensions.
  const hasGraphics = ['kitty', 'sixel'].includes(pane?.protocol)

  function handle(command) {
    if (!command) return
    if (command.type === 'cancel') return {kind:back}
    if (command.type !== 'ui') return
    const {name, ctrl, meta} = command.key
    if (ctrl || meta) return
    const last = items.length - 1
    const move = {left:index-1,up:index-1,right:index+1,down:index+1,home:0,end:last}
    if (Object.hasOwn(move,name)) {
      const next = profiles ? Math.max(0,Math.min(last,move[name])) : (move[name]+items.length) % items.length
      if (profiles && index === next && !notice) return
      index = next
      notice = ''
      return {kind:'paint'}
    }
    if (command.repeated) return
    if (name === 'return') {
      const current = items[index]
      if (current.disabled) {
        notice = available.get(current.id)?.repair ?? (profiles
          ? current.label + ' is coming soon. Choose another console.'
          : current.label + ' is coming soon. Choose Game Boy Advance.')
        return {kind:'paint'}
      }
      return {kind:'library', system:current.id}
    }
  }

  return {
    screen: 'console',
    // Only expose playable console IDs so navigation never remembers an unplayable console.
    get selectedSystem() { return items[index].disabled ? initial : items[index].id },
    handle,
    painted(result) {
      if (profiles && result.visible && result.accepts && !result.wide) top = result.top
    },
    get model() {
      return {
        mode: 'deck',
        catalog: !!profiles,
        ...(profiles && {top, kickerRight:(index+1)+' / '+items.length}),
        title: 'Select console',
        items,
        selected: index,
        notice: notice || undefined,
        aside: profiles ? {art:'deck', protocol:pane?.protocol ?? 'blocks'} : hasGraphics ? {art:'deck'} : undefined,
        footer: [
          {key:'↑ ↓', label:'Move'},
          {key:'Enter', label:'Choose'},
          {key:'Esc', label:'Back'}
        ],
        shortFooter: [{key:'Enter', label:'Choose'}, {key:'Esc', label:'Back'}],
        hint: '↑ ↓ Move    Enter Choose    Esc Back',
        shortHint: 'Enter Choose    Esc Back'
      }
    }
  }
}
