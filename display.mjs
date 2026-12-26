import {FrameBufferRenderable, ImageRenderable, NativeImagePool, resolveImageRenderProtocol} from '@opentui/core'
import {gameCells, previewCells} from './cells.mjs'
import {fitCells} from './fallback.mjs'
import {paintCells} from './renderer.mjs'
import {rasterPlan} from './raster.mjs'
import {preflight} from './terminal/video.mjs'

const W = 240, H = 160
export const layouts = ['Fit', 'Fill', 'Integer']
export const videoModes = ['Sharp', 'Fast', 'Blocks']

// Aspect is the adapter's display width / height. For a non-square
// pixel system, Fit uses that ratio and Integer needs whole pixels on
// both axes. Keep the ideal rectangle distinct from the cell allocation.
export function pictureSize(w, h, layout = 'Fit', source = {}) {
  const {width = W, height = H, aspect = width / height} = source
  if (![w, h, width, height, aspect].every(n => Number.isFinite(n) && n > 0) ||
      !Number.isInteger(width) || !Number.isInteger(height) || !layouts.includes(layout))
    throw RangeError('Invalid picture geometry.')
  if (layout === 'Fill') return {width: w, height: h, layout}
  const fitted = Math.min(w / aspect, h)
  let reason
  if (layout === 'Integer') {
    const zoom = Math.floor(fitted / height + 1e-9)
    const horizontal = zoom * height * aspect / width
    if (zoom < 1 || horizontal < 1) reason = 'Integer needs room for a full frame.'
    else if (Math.abs(horizontal - Math.round(horizontal)) > 1e-8)
      reason = 'Integer cannot preserve this pixel aspect.'
    else return {layout, width: width * Math.round(horizontal), height: height * zoom, zoom}
  }
  return {layout: 'Fit', width: fitted * aspect, height: fitted, reason}
}

export function viewport(cols, rows, resolution, layout='Fit', hideHud=false, source={}, canPad=true) {
  if (![cols, rows].every(n => Number.isSafeInteger(n) && n > 0)) throw RangeError('Invalid pane.')
  const available = Math.max(1, rows - (hideHud ? 0 : 1))
  const measured = Number.isSafeInteger(resolution?.width) && resolution.width >= cols &&
    Number.isSafeInteger(resolution.height) && resolution.height >= rows
  const cw = measured ? resolution.width / cols : 1
  const ch = measured ? resolution.height / rows : 2
  let reason
  if (layout === 'Integer') {
    if (!measured) reason = 'Integer needs measured pane pixels.'
    else if (!Number.isInteger(cw) || !Number.isInteger(ch))
      reason = 'Integer needs a stable whole-pixel grid.'
    else if (!canPad) reason = 'Integer needs exact pixel placement.'
  }
  const ideal = pictureSize(cols * cw, available * ch, reason ? 'Fit' : layout, source)
  const integer = ideal.layout === 'Integer'
  const round = integer ? Math.ceil : Math.round
  const width = Math.min(cols, Math.max(1, round(ideal.width / cw)))
  const height = Math.min(available, Math.max(1, round(ideal.height / ch)))
  const pixelWidth = measured ? Math.round(width * cw) : 0
  const pixelHeight = measured ? Math.round(height * ch) : 0
  const dx = integer ? pixelWidth - ideal.width : 0
  const dy = integer ? pixelHeight - ideal.height : 0
  const padding = dx || dy ? {left: Math.floor(dx/2), right: Math.ceil(dx/2),
    top: Math.floor(dy/2), bottom: Math.ceil(dy/2)} : null
  return {
    width, height, left: Math.floor((cols - width) / 2), top: Math.floor((available - height) / 2),
    pixelWidth, pixelHeight, contentWidth: pixelWidth - dx, contentHeight: pixelHeight - dy, padding,
    layout: ideal.layout, reason: reason ?? ideal.reason, zoom: ideal.zoom,
    gridAdjusted: measured && (pixelWidth !== Math.round(ideal.width) || pixelHeight !== Math.round(ideal.height))
  }
}

// OpenTUI's default output frame budget is 8 MiB. Leave room for base64,
// the status line and protocol overhead even on uncompressible images.
export function uploadSize({pixelWidth:w, pixelHeight:h}, mode, width=W, height=H) {
  if (mode === 'Fast' || !w || !h) return {width, height}
  if (w * h <= 1_500_000) return {width:w, height:h}
  return {width, height}
}

export function display(renderer, game) {
  const source = game && Buffer.from(game.pixels.buffer, game.pixels.byteOffset, game.pixels.byteLength)
  const previous = game && Buffer.alloc(source.length)
  const nativeWidth = game?.width ?? W, nativeHeight = game?.height ?? H
  if (game && game.pixels.length !== nativeWidth * nativeHeight) throw RangeError('Invalid frame size.')
  let surface, pool, raster, planKey, last, skipped=false, failed=false, mode=0

  function nextMode() {
    mode = (mode + 1) % videoModes.length
    failed = false
    last = undefined
  }
  function dispose() {
    pool?.dispose()
    pool = undefined
    raster = planKey = undefined
  }
  function replace(options, graphics) {
    surface?.destroy()
    surface = undefined
    const props = {position:'absolute', ...options}
    if (graphics) {
      surface = new ImageRenderable(renderer, {...props, fit:'fill', onError(){ failed=true }})
    } else {
      dispose()
      surface = new FrameBufferRenderable(renderer, props)
    }
    renderer.root.add(surface)
  }
  function publish(size, smooth, padding) {
    const next = [size.width, size.height, smooth, padding?.left, padding?.top,
      padding?.right, padding?.bottom].join('/')
    if (next !== planKey) {
      dispose()
      raster = rasterPlan(nativeWidth, nativeHeight, size, smooth, padding)
      pool = new NativeImagePool({width:raster.width, height:raster.height,
        capacity:3, owner:renderer.nativeScene.resourceContext})
      planKey = next
    }
    const pixels = raster.render(game.pixels)
    const frame = pool.publishPixels(pixels, {format:'bgra8', alpha:'opaque'})
    if (!frame) return false // Retry the newest picture when a slot is free.
    try {
      surface.source = frame
      return true
    } finally { frame.dispose() }
  }
  function draw(ui, frames, hideHud, force=false, pane) {
    const {width:cols, height:rows, resolution, capabilities} = renderer
    const requested = ui.video ?? videoModes[mode]
    const offered = game && !failed && requested !== 'Blocks'
      ? resolveImageRenderProtocol('auto', capabilities, resolution?.width > 0 && resolution.height > 0) : 'blocks'
    const agreed = !pane || (pane.protocol === offered && pane.state.columns === cols && pane.state.rows === rows &&
      resolution?.width === pane.pixels?.width && resolution?.height === pane.pixels?.height)
    const check = box => preflight({protocol: agreed ? offered : 'blocks', video: game ? requested : 'Blocks',
      capacity: Number(renderer.nativeSession?.maxAtomicWriteBytes), columns: cols, rows,
      width: box.pixelWidth, height: box.pixelHeight, sourceWidth: nativeWidth, sourceHeight: nativeHeight,
      reason: failed ? 'Image failed' : pane?.reason?.split(' · ')[0]})
    let box = viewport(cols, rows, resolution, ui.layout, hideHud, game ?? {}, requested === 'Sharp')
    let plan = check(box)
    if (box.layout === 'Integer' && plan.video !== 'Sharp') {
      box = viewport(cols, rows, resolution, ui.layout, hideHud, game, false)
      plan = check(box)
    }
    const {protocol, video, reason} = plan
    // Reserve the explanation before allocating a raster. Drawing a label
    // on top of a Kitty image can clip its bottom row into partial tiles.
    if (hideHud && pane && reason)
      return {...draw(ui, frames, false, force, pane), notice: true}
    const graphics = protocol !== 'blocks'
    const {left, top, width, height, pixelWidth, pixelHeight, contentWidth, contentHeight} = box
    // Avoid decimating Scale2x back to 1× on tiny panes or while probing.
    const smooth = !!ui.smooth && graphics && video === 'Sharp' &&
      contentWidth > nativeWidth && contentHeight > nativeHeight
    const geometry = [width,height,left,top,protocol].join('/')
    const key = [geometry,pixelWidth,pixelHeight,contentWidth,contentHeight,ui.scene,video,smooth].join('/')
    const frame = game ? frames : Math.floor(frames/12)
    const changed = force || key !== last?.key
    const redraw = changed || skipped || (last?.frame !== frame && (!game || !source.equals(previous)))
    if (redraw) {
      if (graphics) {
        try {
          if (last?.geometry !== geometry) replace({left,top,width,height}, true)
          const size = box.padding ? {width:contentWidth,height:contentHeight} :
            uploadSize(box, video, nativeWidth, nativeHeight)
          skipped = !publish(size, smooth, box.padding)
        } catch {
          // A failed allocation or protocol switch must not take the emulator down.
          failed = true
          last = undefined
          return draw(ui, frames, hideHud, true, pane)
        }
      } else {
        if (last?.geometry !== geometry) replace({left,top,width,height}, false)
        const cells = game ? gameCells(game.pixels, nativeWidth, nativeHeight) : previewCells(ui.scene, frames)
        paintCells(surface, fitCells(cells, width, height))
        skipped = false
      }
      if (game && !skipped) source.copy(previous)
    }
    last = {geometry, key, frame}
    const output = graphics && pixelWidth ? contentWidth+'×'+contentHeight : width+'×'+height+' cells'
    const method = graphics ? (protocol === 'kitty' ? 'Kitty' : 'Sixel')+' '+
      video+(reason ? ' ('+reason+')' : '')+(smooth?' Scale2x':'') :
      reason ? 'Blocks · '+reason+' · retry G' : 'Blocks'
    return {method, output, protocol, box, video, requested, reason, smooth, bytes: plan.bytes, skipped, redraw}
  }
  function visible(show) {
    if (surface) surface.visible = show
  }
  function remove() {
    surface?.destroy()
    surface = last = undefined
    dispose()
  }
  return {draw, nextMode, dispose, remove, visible, get failed() { return failed },
    get sharp() { return videoModes[mode] === 'Sharp' }}
}
