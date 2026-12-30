// OpenTUI 0.9.19 sends Kitty, OSC, cursor and mode queries during setup.
// On Windows keep just screen, paste, focus and supported measurement controls.
// Tames asks for the keyboard mask separately. Apple only needs DECRQM removed.
export function startupOutput(output, windows) {
  // Let NativeSession manage drain, errors and teardown on stdout itself.
  const sink = Object.create(output)
  sink.on = output.on.bind(output)
  sink.off = output.off.bind(output)
  sink.emit = output.emit.bind(output)
  let startup = true
  sink.finishStartup = () => { startup = false }
  sink.write = (bytes, encoding, done) => {
    if (startup && bytes.length) {
      const text = Buffer.from(bytes).toString('latin1')
      if (windows) {
        // The first synchronized paint can share the final setup write.
        const start = text.search(/\x1b\[(?:\?2026h|1;1H)/)
        const prefix = start < 0 ? text : text.slice(0,start)
        const controls = prefix.match(/\x1b\[(?:\?(?:25l|1049h|2004h|1004h)|14t|c)/g) ?? []
        if (start >= 0) startup = false
        bytes = Buffer.from(controls.join('') + (startup ? '' : text.slice(start)), 'latin1')
      } else {
        startup = !text.includes('\x1b[?1049h')
        bytes = Buffer.from(text.replace(/\x1b\[\?\d+\$p/g, ''), 'latin1')
      }
    }
    return output.write(bytes, encoding, done)
  }
  return sink
}

// The pinned OpenTUI driver writes fd 1 from a native thread, bypassing
// stdout.write. Observe completed byte counts only in the opt-in measurement
// process. Leave the writer, its scheduling, and all return values intact.
export function measureWriter(writer, metrics) {
  const lib = writer.renderLib, target = writer.session
  const names = ['sessionPostStdout', 'sessionDrainStdout', 'sessionCompleteOutput']
  if (!names.every(name => typeof lib[name] === 'function')) throw Error('Unmeasurable terminal driver.')
  const originals = names.map(name => Object.getOwnPropertyDescriptor(lib, name))
  for (const name of names) {
    const method = lib[name]
    lib[name] = function(context, session, ...args) {
      const result = method.call(this, context, session, ...args)
      if (session === target) {
        if (name === 'sessionCompleteOutput') {
          if (args[1]) metrics.written(args[0].byteCount)
        } else metrics.written(name === 'sessionPostStdout' ? result.written : result)
      }
      return result
    }
  }
  return () => names.forEach((name, i) => {
    if (originals[i]) Object.defineProperty(lib, name, originals[i])
    else delete lib[name]
  })
}
