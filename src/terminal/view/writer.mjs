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
