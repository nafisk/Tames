import {PassThrough} from 'node:stream'

// Every renderer dependency, including transitive layout imports, follows
// the process-local Windows check. Static siblings would evaluate too soon.
if (process.platform === 'win32') {
  if (!import.meta.main) throw Error('Private Windows view required.')
  await import('../../systems/windows.mjs')
}
const {BoxRenderable, createCliRenderer, FrameBufferRenderable, NativeSession, TextRenderable, resolveImageRenderProtocol} = await import('@opentui/core')
const {videoCounters} = await import('../../contracts/metrics.mjs')
const {directAppleTerminal} = await import('../probes.mjs')
const {measureWriter, startupOutput} = await import('./writer.mjs')
const {pictures} = await import('./picture.mjs')
const {layout, menuPage, palette: defaultPalette, screenText} = await import('../../ui/layouts/layout.mjs')
const {illustrations} = await import('./illustrations.mjs')
const {submitPicture} = await import('../video.mjs')
const {fitCells} = await import('../fallback.mjs')
const {paintCells} = await import('../renderer.mjs')

// A cell picture is already composed by its caller. Keep the art, animation
// clock and controls out of this process. Footer-only updates reuse the grid.
export function cellPicture(renderer) {
  let surface, line
  function clear() {
    surface?.destroy()
    line?.destroy()
    surface = line = undefined
  }
  function draw({box, cells, footer}) {
    if (!box) {
      surface?.destroy()
      surface = undefined
    } else if (cells) {
      const {width, height, top, left} = box
      if (![width,height,top,left].every(Number.isSafeInteger) || width <= 0 || height <= 0 ||
          top < 0 || left < 0 || width + left > renderer.width || height + top > renderer.height ||
          !Array.isArray(cells) || !cells.length || !cells[0]?.length ||
          cells.length * cells[0].length > 65536 || !cells.every(row => Array.isArray(row) &&
            row.length === cells[0].length && row.every(([glyph, fg, bg]) =>
              (glyph === ' ' || glyph === '▀') && /^#[a-f0-9]{6}$/i.test(fg) && /^#[a-f0-9]{6}$/i.test(bg))))
        throw Error('Invalid cell picture.')
      if (surface?.width !== width || surface?.height !== height) {
        surface?.destroy()
        surface = new FrameBufferRenderable(renderer, {position:'absolute', width, height, top, left})
        renderer.root.add(surface)
      }
      surface.top = top
      surface.left = left
      paintCells(surface, fitCells(cells, width, height))
    }
    if (footer) {
      if (!line) {
        line = new TextRenderable(renderer, {position:'absolute', height:1, wrapMode:'none', zIndex:1})
        renderer.root.add(line)
      }
      const text = footer.text.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu,'').slice(0, renderer.width)
      line.content = text
      line.fg = footer.tone === 'error' ? '#ff907e' : footer.tone === 'fast' ? '#ffc578' : '#9beac9'
      line.left = Math.floor((renderer.width - text.length) / 2)
      line.top = Math.max(0, renderer.height - 1)
    }
    if (line) line.visible = !!footer
  }
  return {draw, clear}
}

// One node per occupied row, behind the artwork. OpenTUI clears the old
// bounds of a shortened or removed node in the same retained scene.
export function screenRows(renderer) {
  const layer = new BoxRenderable(renderer, {position:'absolute', top:0, left:0, width:'100%', height:'100%'})
  renderer.root.add(layer)
  const rows = new Map()
  let colors

  function draw(page, color) {
    const next = color ? page.palette ?? defaultPalette : undefined
    const recolor = next !== colors
    if (recolor) {
      colors = next
      layer.backgroundColor = colors?.base
    }
    for (const [top, row] of rows) {
      if (page.lines[top]?.length) continue
      row.node.destroy()
      rows.delete(top)
    }
    for (const [top, runs] of page.lines.entries()) {
      if (!runs.length) continue
      const old = rows.get(top)
      if (old && !recolor && old.columns === page.columns && old.color === color &&
          old.runs.length === runs.length && runs.every(({text,tone}, i) =>
            old.runs[i].text === text && (!color || old.runs[i].tone === tone))) continue
      const node = old?.node ?? new TextRenderable(renderer, {
        position:'absolute', top, left:0, width:'100%', height:1, wrapMode:'none'
      })
      node.content = color ? screenText({lines:[runs],palette:colors}) : page.plain[top]
      if (!old) layer.add(node)
      rows.set(top, {node, runs, color, columns:page.columns})
    }
  }

  function clear() {
    for (const {node} of rows.values()) node.destroy()
    rows.clear()
    if (colors) layer.backgroundColor = undefined
    colors = undefined
  }
  return {draw, clear}
}

export async function createView({width, height, measure}, output = process.stdout, windows = process.platform === 'win32') {
  const replies = new PassThrough()
  const apple = !windows && directAppleTerminal()
  const stdout = windows || apple ? startupOutput(output, windows) : output
  // OpenTUI prefers stdout's grid over the explicit dimensions. Only the
  // controller refreshes the Windows console size, including before retries.
  if (windows) Object.defineProperties(stdout, {columns:{value:undefined}, rows:{value:undefined}})
  const writer = new NativeSession(stdout, {closeTimeoutMs: 400})
  const metrics = measure
  const restore = metrics && measureWriter(writer, metrics)
  const state = () => writer.renderLib.sessionGetRendererState(writer.context, writer.session)
  const renderer = await createCliRenderer({
    width, height, stdin: replies, stdout, nativeSession: writer,
    ...(windows && {remote:false, forwardEnvKeys:[], environment:{COLORTERM:'truecolor'}}),
    ...(apple && {remote: false, environment: {OPENTUI_GRAPHICS:'0'}}),
    bufferedOutput: 'stdout', screenMode: 'alternate-screen', backgroundColor: defaultPalette.base,
    kittyImageTransport: 'zlib', consoleMode: 'disabled', externalOutputMode: 'passthrough',
    useMouse: false, exitSignals: [], exitOnCtrlC: false,
    useKittyKeyboard: {disambiguate: false, alternateKeys: false}
  })
  if (windows) {
    await writer.idle()
    stdout.finishStartup()
  }
  const body = new TextRenderable(renderer, {wrapMode: 'none'})
  let keyboard = false
  renderer.root.add(body)
  const menu = screenRows(renderer)
  let showingMenu = false
  function leaveMenu() {
    if (!showingMenu) return
    menu.clear()
    showingMenu = false
  }
  const picture = pictures(renderer, state, metrics)
  const art = illustrations(renderer)
  const cells = cellPicture(renderer)
  function info() {
    return {columns: renderer.width, rows: renderer.height, pixels: renderer.resolution,
      protocol: resolveImageRenderProtocol('auto', renderer.capabilities, !!renderer.resolution),
      capacity: Number(writer.maxAtomicWriteBytes), direct: writer.usesOutput(stdout),
      physicalInput: !!process.stdin.isTTY, controlled: renderer.stdin === replies}
  }
  async function run(type, data) {
    const before = metrics && type === 'text' && state()
    if (['clear','screen','frame','text'].includes(type)) cells.clear()
    switch (type) {
      case 'cells':
        if (data.width !== renderer.width || data.height !== renderer.height) return info()
        leaveMenu()
        art.clear()
        picture.clear()
        body.content = ''
        cells.draw(data)
        break
      case 'info': return info()
      case 'screen': {
        const {epoch,paneRevision,sequence,model} = data
        const pane = info()
        // OpenTUI can report Kitty even after the terminal rejects our probe.
        if (model.graphics === false) pane.protocol = 'blocks'
        const {columns,rows} = pane
        const color = model.color !== false && !process.env.NO_COLOR
        const dimensions = {columns,rows,widthMethod:renderer.widthMethod,protocol:pane.protocol}
        if (!showingMenu) {
          picture.clear()
          body.content = ''
          showingMenu = true
        }
        const plain = {...model,color,aside:model.aside?.art ? undefined : model.aside}
        let graphics = color && pane.pixels && ['kitty','sixel'].includes(pane.protocol)
        const blockArt = color &&
          (model.mode === 'deck' && model.catalog || model.mode === 'home' && model.shortcuts)
        const nativePage = () => layout(blockArt && pane.protocol === 'blocks' ? model : plain, dimensions)
        let page = graphics ? menuPage(model,dimensions) : nativePage()
        async function draw() {
          const start = state()
          if (!await art.place(page,pane,model.aside?.frame)) return false
          let complete = false
          try {
            menu.draw(page,color)
            complete = await submitPicture({renderer,state,before:start,
              failed:() => art.failed || renderer.width !== columns || renderer.height !== rows})
            return complete
          } finally { art.finish(complete) }
        }
        let submitted
        const resized = () => renderer.width !== columns || renderer.height !== rows
        for (let step = 0; step < 5; step++) {
          try { submitted = await draw() }
          catch (error) {
            if (!page.art && !page.labels && !page.lettering) throw error
            submitted = false
          }
          if (submitted || resized()) break
          // Large and Standard Home can share a scale but use different label sizes.
          const tryStandard = step === 0 && page.lettering && model.menuSize === 'large'
          if (windows && pane.protocol === 'sixel') {
            // Keep the logo and console cards even if the whole Sixel group cannot fit.
            graphics = false
            dimensions.protocol = pane.protocol = 'blocks'
            page = nativePage()
          } else if (graphics && (page.menuScale > 2 || tryStandard)) {
            page = menuPage(model,{...dimensions,maxScale:Math.max(2, page.menuScale - 1)})
          } else if (graphics && (page.labels || page.lettering)) {
            page = layout(model,{...dimensions,scale:1,maxScale:1})
          } else if (page.art) {
            page = layout(plain,{...dimensions,scale:1,maxScale:1})
          } else break
        }
        const {tiny,accepts,top,count,selectedRow,wide,carouselStride} = page
        return {action:type,epoch,paneRevision,sequence,submitted,columns,rows,tiny,accepts,
          actual:{columns,rows,pixels:pane.pixels},top,count,selectedRow,wide,art:!!page.art,
          menuScale:page.menuScale ?? 1,...(carouselStride ? {carouselStride} : undefined)}
      }
      case 'clear':
        leaveMenu()
        art.clear()
        picture.clear()
        body.content = ''
        break
      case 'frame': {
        const {session, branch, geometry, sequence, ticket, kind, epoch, paneRevision} = data
        const {width: columns, height: rows} = renderer
        const tiny = columns < 12 || rows < 5
        if (tiny) return {action:type, submitted:false, tiny, accepts:false, columns, rows}
        leaveMenu()
        art.clear()
        body.content = ''
        const output = await picture.show(data)
        const accepts = output.submitted && renderer.width === columns && renderer.height === rows
        return {...output, action:type, session, branch, geometry, sequence, ticket, kind,
          epoch, paneRevision, columns, rows, tiny, accepts}
      }
      case 'metrics': return metrics ? metrics.report() : null
      case 'reply':
        if (!Buffer.isBuffer(data) || data.length > 8192 || data[0] !== 27)
          throw Error('Invalid terminal reply.')
        if (windows && !/^\x1b\[(?:\?[\d;]+c|4;\d+;\d+t)$/.test(data.toString('latin1'))) return info()
        replies.write(data)
        if (windows) renderer.pause()
        return info()
      case 'text':
        if (typeof data !== 'string' || data.length > 65536) throw Error('Invalid view text.')
        leaveMenu()
        art.clear()
        picture.clear()
        body.content = data.replace(/[\p{Cc}\p{Bidi_Control}]/gu, char => char === '\n' ? char : '')
        break
      case 'resize':
        art.clearCells()
        renderer.resize(data.width, data.height)
        if (windows) {
          // Cancel OpenTUI's automatic paint of the previous grid. Only
          // the next screen or frame has the newly measured geometry.
          renderer.pause()
          return info()
        }
        break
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
      cells.clear()
      menu.clear()
      renderer.destroy()
      try { await renderer.closed }
      finally { replies.destroy(); if (restore) restore() }
    }
    return metrics ? metrics.report() : null
  }
  if (windows) renderer.pause()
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
      } else metrics = data.measure ? videoCounters() : undefined
      view = await createView({...data, measure: metrics})
      value = view.info()
    } else if (type === 'close') value = await finish()
    else value = await view.run(type, data)
    if (process.connected) process.send({sequence, action: type, ok: true, value})
  }
  process.on('message', message => {
    queue = queue.then(() => handle(message)).catch(() => {
      if (message.type === 'close') process.exitCode = 1
      if (process.connected) process.send({sequence: message.sequence, action: message.type, ok: false})
    })
  })
  process.once('disconnect', () => {
    const deadline = setTimeout(() => process.exit(1), 1100)
    queue.then(finish).catch(() => { process.exitCode = 1 }).finally(() => clearTimeout(deadline))
  })
}
