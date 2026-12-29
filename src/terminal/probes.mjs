const csi = '\x1b['
const push = csi + '>11u'
const pop = csi + '<u'

// Apple Terminal prints parts of DECRQM and Kitty APC queries as text.
// A multiplexer owns its own protocol even if TERM_PROGRAM was inherited.
export function directAppleTerminal({TERM_PROGRAM, TERM, TMUX, STY, ZELLIJ} = process.env) {
  return TERM_PROGRAM === 'Apple_Terminal' && !TMUX && !STY && !ZELLIJ &&
    !/^(?:screen|tmux)(?:[-.]|$)/.test(TERM)
}

// OpenTUI owns alternate screen, paste and focus reporting. We request
// keyboard events separately so support depends on the *returned* mask.
export function terminalProbes({keyboard = 220, focus = 250, pixels = 300, passive = false,
  windows = process.platform === 'win32'} = {}) {
  const limited = windows || directAppleTerminal()
  const delays = limited ? {keyboard, pixels} : {keyboard, focus, pixels}
  const pending = new Map()
  let pushed = false, report = {}
  function begin(now) {
    expire(now)
    if (pending.size) throw Error('Measurement already in progress.')
    report = {}
    for (const [name, delay] of Object.entries(delays)) pending.set(name, now + delay)
    const enable = pushed ? '' : push
    pushed = true
    return Buffer.from(enable + csi + '?u' + (limited ? '' : csi + '?1004$p') + csi + '14t')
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
      // Mode 2 is supported but off. In play we need it enabled.
      report.focus = ['1', '3'].includes(focus[1]) || (passive && focus[1] === '2')
        ? 'supported' : 'unsupported'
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

// Keep the id distinct from OpenTUI's startup query. DA1 option 4 is
// the Sixel capability. A generic DA reply cannot establish Kitty support.
let nextId = 42000
export function graphicsProbe(windows = process.platform === 'win32') {
  const limited = windows || directAppleTerminal()
  const id = ++nextId, prefix = '\x1b_Gi=' + id + ';'
  const query = limited ? '' : '\x1b_Ga=q,i=' + id + ',s=1,v=1,f=24,t=d;AAAA\x1b\\'
  let kitty, sixel
  function observe(raw) {
    if (!limited && raw.startsWith(prefix) && raw.endsWith('\x1b\\'))
      kitty ??= raw.slice(prefix.length, -2) === 'OK'
    const da = /^\x1b\[\?(\d+(?:;\d+){1,32})c$/.exec(raw)
    if (da) sixel ??= da[1].split(';').slice(1).includes('4')
  }
  function result() {
    if (kitty) return 'kitty'
    if (sixel) return 'sixel'
    return kitty === false ? 'unsupported' : 'untested'
  }
  return {observe, result, query: Buffer.from(query + csi + 'c')}
}
