const csi = '\x1b['
const push = csi + '>11u'
const pop = csi + '<u'

// OpenTUI owns alternate screen, paste and focus reporting. We request
// keyboard events separately so support depends on the *returned* mask.
export function terminalProbes({keyboard = 220, focus = 250, pixels = 300} = {}) {
  const pending = new Map()
  let pushed = false, report = {}
  function begin(now) {
    expire(now)
    if (pending.size) throw Error('Measurement already in progress.')
    report = {}
    for (const [name, delay] of Object.entries({keyboard, focus, pixels})) pending.set(name, now + delay)
    const enable = pushed ? '' : push
    pushed = true
    return Buffer.from(enable + csi + '?u' + csi + '?1004$p' + csi + '14t')
  }
  function expire(now) {
    for (const [name, deadline] of pending) if (now >= deadline) pending.delete(name)
  }
  function observe(raw, now) {
    expire(now)
    const flags = /^\x1b\[\?(\d{1,5})u$/.exec(raw)
    const focus = /^\x1b\[\?1004;([0-4])\$y$/.exec(raw)
    const size = /^\x1b\[4;(\d{1,5});(\d{1,5})t$/.exec(raw)
    if (flags && Number(flags[1]) <= 65535 && pending.delete('keyboard')) {
      report.mask = Number(flags[1])
      report.releases = report.mask & 2 ? 'supported' : 'unsupported'
    } else if (focus && pending.delete('focus')) {
      report.focus = ['1', '3'].includes(focus[1]) ? 'supported' : 'unsupported'
    } else if (size && size.slice(1).every(n => n > 0 && n <= 65535) && pending.delete('pixels')) {
      report.pixels = {width: Number(size[2]), height: Number(size[1])}
    }
  }
  function result(now) {
    expire(now)
    return {pending: [...pending.keys()], focus: 'untested', releases: 'untested', pixels: 'untested',
      ...structuredClone(report), source: report.releases === 'supported' ? 'kitty' : 'legacy'}
  }
  function shutdown() {
    pending.clear()
    report = {}
    const bytes = pushed ? pop : ''
    pushed = false
    return Buffer.from(bytes)
  }
  return {begin, observe, result, shutdown}
}
