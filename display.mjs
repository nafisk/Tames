import {FrameBufferRenderable, ImageRenderable, NativeImagePool, resolveImageRenderProtocol} from '@opentui/core'
import {gameCells, previewCells} from './cells.mjs'
import {fitCells} from './fallback.mjs'
import {paintCells} from './renderer.mjs'
import {rasterPlan} from './raster.mjs'
import {preflight} from './terminal/video.mjs'

import {layouts, videoModes, viewport} from './host/geometry.mjs'
export {layouts, videoModes, viewport, pictureSize} from './host/geometry.mjs'

const W = 240, H = 160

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
