import {PassThrough} from 'node:stream'
import {createCliRenderer, NativeSession, TextRenderable, resolveImageRenderProtocol} from '@opentui/core'
import {measurements, measureWriter} from '../../runtime/metrics.mjs'
import {pictures} from './picture.mjs'
import {layout, screenText} from '../../ui/layouts/layout.mjs'
import {illustrations} from './illustrations.mjs'
import {submitPicture} from '../video.mjs'

export async function createView({width, height, measure}) {
  const replies = new PassThrough()
  const writer = new NativeSession(process.stdout, {closeTimeoutMs: 400})
  const metrics = measure
  const restore = metrics && measureWriter(writer, metrics)
  const state = () => writer.renderLib.sessionGetRendererState(writer.context, writer.session)
  const renderer = await createCliRenderer({
    width, height, stdin: replies, stdout: process.stdout, nativeSession: writer,
    bufferedOutput: 'stdout', screenMode: 'alternate-screen', backgroundColor: '#0e171e',
    kittyImageTransport: 'zlib', consoleMode: 'disabled', externalOutputMode: 'passthrough',
    useMouse: false, exitSignals: [], exitOnCtrlC: false,
    useKittyKeyboard: {disambiguate: false, alternateKeys: false}
  })
  const body = new TextRenderable(renderer, {wrapMode: 'none'})
  let keyboard = false
  renderer.root.add(body)
  const picture = pictures(renderer, state, metrics)
  const art = illustrations(renderer)
  function info() {
    return {columns: renderer.width, rows: renderer.height, pixels: renderer.resolution,
      protocol: resolveImageRenderProtocol('auto', renderer.capabilities, !!renderer.resolution),
      capacity: Number(writer.maxAtomicWriteBytes), direct: writer.usesOutput(process.stdout),
      physicalInput: !!process.stdin.isTTY, controlled: renderer.stdin === replies}
  }
  async function run(type, data) {
    const before = metrics && type === 'text' && state()
    switch (type) {
      case 'info': return info()
      case 'screen': {
        const {epoch,model} = data
        const pane = info()
        const {columns,rows} = pane
        const color = model.color !== false && !process.env.NO_COLOR
        const dimensions = {columns,rows,widthMethod:renderer.widthMethod}
        picture.clear()
        const plain = model.aside?.art ? {...model,aside:undefined} : model
        const graphics = color && pane.pixels && ['kitty','sixel'].includes(pane.protocol)
        let page = layout(graphics?model:plain,dimensions)
        async function draw() {
          const start = state()
          if (!await art.place(page,pane,model.aside?.frame)) return false
          body.content = screenText(page,color)
          return submitPicture({renderer,state,before:start,
            failed:() => art.failed || renderer.width !== columns || renderer.height !== rows})
        }
        let submitted
        try { submitted = await draw() }
        catch (error) { if (!page.art) throw error }
        if (!submitted && page.art) {
          art.clear()
          page = layout(plain,dimensions)
          submitted = await draw()
        }
        const {tiny,accepts,top,count,selectedRow,wide} = page
        return {epoch,submitted,columns,rows,tiny,accepts,top,count,selectedRow,wide,art:!!page.art}
      }
      case 'clear':
        art.clear()
        picture.clear()
        body.content = ''
        break
      case 'frame': {
        art.clear()
        body.content = ''
        const {session, branch, geometry, sequence, ticket} = data
        return {...await picture.show(data), session, branch, geometry, sequence, ticket}
      }
      case 'metrics': return metrics ? metrics.report().video : null
      case 'reply':
        if (!Buffer.isBuffer(data) || data.length > 8192 || data[0] !== 27)
          throw Error('Invalid terminal reply.')
        replies.write(data)
        return info()
      case 'text':
        art.clear()
        if (typeof data !== 'string' || data.length > 65536) throw Error('Invalid view text.')
        picture.clear()
        body.content = data.replace(/[\p{Cc}\p{Bidi_Control}]/gu, char => char === '\n' ? char : '')
        break
      case 'resize': renderer.resize(data.width, data.height); break
      case 'control':
        if (!Buffer.isBuffer(data) || data.length > 4096 || data[0] !== 27)
          throw Error('Invalid terminal control.')
        if (!writer.write(data)) {
          await writer.idle()
          if (!writer.write(data)) throw Error('Output is busy.')
        }
        if (data.includes('\x1b[>11u')) keyboard = true
        if (data.includes('\x1b[<u')) keyboard = false
        await writer.idle()
        return info()
      default: throw Error('Unknown view operation.')
    }
    renderer.requestRender()
    await renderer.idle()
    if (before) {
      const after = state()
      if (after.frameCount > before.frameCount && after.droppedFrames === before.droppedFrames)
        metrics.submitted()
      else metrics.skip()
    }
    return info()
  }
  async function close() {
    try {
      if (keyboard) await run('control', Buffer.from('\x1b[<u'))
    } finally {
      art.clear()
      picture.clear()
      renderer.destroy()
      try { await renderer.closed }
      finally { replies.destroy(); if (restore) restore() }
    }
    return metrics ? metrics.report().video : null
  }
  return {info, run, close}
}

if (import.meta.main && process.send) {
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM', 'SIGQUIT']) process.on(signal, () => {})
  let view, closing, metrics, queue = Promise.resolve()
  async function finish() {
    if (closing) return closing
    closing = Promise.resolve().then(() => view?.close())
    return closing
  }
  async function handle({sequence, type, data}) {
    let value
    if (type === 'start' && !view || type === 'recreate' && view) {
      if (view) {
        await view.close()
        view = undefined
      } else metrics = data.measure ? measurements() : undefined
      view = await createView({...data, measure: metrics})
      value = view.info()
    } else if (type === 'close') value = await finish()
    else value = await view.run(type, data)
    if (process.connected) process.send({sequence, ok: true, value})
  }
  process.on('message', message => {
    queue = queue.then(() => handle(message)).catch(() => {
      if (message.type === 'close') process.exitCode = 1
      if (process.connected) process.send({sequence: message.sequence, ok: false})
    })
  })
  process.once('disconnect', () => {
    const deadline = setTimeout(() => process.exit(1), 1100)
    queue.then(finish).catch(() => { process.exitCode = 1 }).finally(() => clearTimeout(deadline))
  })
}
