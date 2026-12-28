// Remember a selection per playable console. Browsing a disabled card
// never changes the console used by Search or the next library visit.
export function selectionMemory(systems) {
  const keys = new Map()
  const valid = id => systems.includes(id) ? id : systems[0]
  let current = systems[0], chosen = false
  return {
    get system() { return current },
    get selected() { return keys.get(current) },
    choose(id) { current = valid(id); chosen = true },
    remember(key) { if (key) keys.set(current, key) },
    leave(page) {
      if ((!chosen && page?.screen === 'home' || page?.screen === 'console') && page.selectedSystem) {
        current = valid(page.selectedSystem)
        chosen = true
      }
      if (page?.screen === 'library' && page.selected)
        keys.set(valid(page.system ?? current), page.selected)
    }
  }
}
