import {FrameBufferRenderable, ImageRenderable, NativeImagePool, resolveImageRenderProtocol} from '@opentui/core'
import {gameCells, previewCells, pixelFilter} from './cells.mjs'
import {fitCells} from './fallback.mjs'
import {paintCells} from './renderer.mjs'
import {scale2x} from './scale2x.mjs'

const W = 240, H = 160
export const layouts = ['Fit', 'Fill', 'Integer']
export const videoModes = ['Sharp', 'Fast', 'Blocks']

// A terminal places images on whole cells. Use its actual pixel geometry,
// including after a zoom or split, and assume 2:1 only until it replies.
export function viewport(cols, rows, resolution, layout='Fit', hideHud=false) {
  const available = Math.max(1, rows - (hideHud ? 0 : 1))
  const measured = resolution?.width > 0 && resolution.height > 0
  const cw = measured ? resolution.width / cols : 1
  const ch = measured ? resolution.height / rows : 2
  let width = cols, height = available
  if (layout !== 'Fill') {
    let scale = Math.min(cols * cw / W, available * ch / H)
    if (layout === 'Integer' && measured && scale >= 1) scale = Math.floor(scale)
    width = Math.max(1, Math.round(W * scale / cw))
    height = Math.max(1, Math.round(H * scale / ch))
  }
  return {
    width, height,
    left: Math.floor((cols - width) / 2), top: Math.floor((available - height) / 2),
    pixelWidth: measured ? Math.round(width * cw) : 0,
    pixelHeight: measured ? Math.round(height * ch) : 0,
  }
}

// OpenTUI's default output frame budget is 8 MiB. Leave room for base64,
// the status line and protocol overhead even on uncompressible images.
export function uploadSize({pixelWidth:w, pixelHeight:h}, mode) {
  if (mode === 'Fast' || w < W || h < H) return {width:W, height:H}
  if (w * h <= 1_500_000) return {width:w, height:h}
  return {width:W*6, height:H*6}
}

export function display(renderer, game) {
  const source = game && Buffer.from(game.pixels.buffer, game.pixels.byteOffset, game.pixels.byteLength)
  const previous = game && Buffer.alloc(source.length)
  const filter = game && pixelFilter()
  let surface, pool, expanded, expandedBytes, last, skipped=false, failed=false, mode=0

  function nextMode() {
    mode = (mode + 1) % videoModes.length
    failed = false
    last = undefined
  }
  function dispose() {
    pool?.dispose()
    pool = undefined
    expanded = expandedBytes = undefined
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
  function publish(style, size, smooth) {
    const width = smooth ? W*2 : W, height = smooth ? H*2 : H
    if (pool?.width !== width) {
      dispose()
      pool = new NativeImagePool({width, height, capacity:3, owner:renderer.nativeScene.resourceContext})
      if (smooth) {
        expanded = new Uint32Array(width * height)
        expandedBytes = new Uint8Array(expanded.buffer)
      }
    }
    let pixels = style === 0 ? source : filter(style, game.pixels)
    if (smooth) {
      const colors = style === 0 ? game.pixels : new Uint32Array(pixels.buffer, pixels.byteOffset, W*H)
      scale2x(colors, W, expanded)
      pixels = expandedBytes
    }
    // mGBA's XRGB8888 has an unused high byte. Supply opaque alpha explicitly.
    const frame = pool.publishPixels(pixels, {format:'bgra8', alpha:'opaque'})
    if (!frame) return false // The renderer still holds every slot. Try the latest frame next tick.
    let scaled
    try {
      if (size.width !== width || size.height !== height)
        scaled = frame.resize({...size, kernel:'nearest'})
      surface.source = scaled ?? frame
      return true
    } finally {
      scaled?.dispose()
      frame.dispose()
    }
  }
  function draw(ui, frames, hideHud, force=false) {
    const {width:cols, height:rows, resolution, capabilities} = renderer
    const box = viewport(cols, rows, resolution, ui.layout, hideHud)
    const {left, top, width, height, pixelWidth, pixelHeight} = box
    const video = videoModes[mode]
    // Midnight deliberately uses terminal characters. Keep text previews on
    // the same path as their original gallery, even in graphical terminals.
    const protocol = game && ui.style !== 3 && !failed && video !== 'Blocks'
      ? resolveImageRenderProtocol('auto', capabilities, pixelWidth > 0 && pixelHeight > 0) : 'blocks'
    const graphics = protocol !== 'blocks'
    // Avoid decimating Scale2x back to 1× on tiny panes or while probing.
    const smooth = !!ui.smooth && graphics && video === 'Sharp' && pixelWidth > W && pixelHeight > H
    const geometry = [width,height,left,top,protocol].join('/')
    const key = [geometry,pixelWidth,pixelHeight,ui.style,ui.scene,video,smooth].join('/')
    const frame = game ? frames : Math.floor(frames/12)
    const changed = force || key !== last?.key
    const redraw = changed || skipped || (last?.frame !== frame && (!game || !source.equals(previous)))
    if (redraw) {
      if (graphics) {
        try {
          if (last?.geometry !== geometry) replace({left,top,width,height}, true)
          skipped = !publish(ui.style, uploadSize(box, video), smooth)
        } catch {
          // A failed allocation or protocol switch must not take the emulator down.
          failed = true
          last = undefined
          return draw(ui, frames, hideHud, true)
        }
      } else {
        if (last?.geometry !== geometry) replace({left,top,width,height}, false)
        const cells = game ? gameCells(ui.style, game.pixels) : previewCells(ui.style, ui.scene, frames)
        paintCells(surface, fitCells(cells, width, height))
        skipped = false
      }
      if (game && !skipped) source.copy(previous)
    }
    last = {geometry, key, frame}
    const output = graphics && pixelWidth ? pixelWidth+'×'+pixelHeight : width+'×'+height+' cells'
    const method = graphics ? (protocol === 'kitty' ? 'Kitty' : 'Sixel')+' '+video+(smooth?' Scale2x':'') : failed ? 'Blocks (retry G)' : 'Blocks'
    return {method, output, protocol, box}
  }
  function visible(show) {
    if (surface) surface.visible = show
  }
  return {draw, nextMode, dispose, visible}
}
