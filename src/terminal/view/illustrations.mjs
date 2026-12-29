import {FrameBufferRenderable, ImageRenderable, NativeImagePool} from '@opentui/core'
import {gameCells} from '../cells.mjs'
import {fitCells} from '../fallback.mjs'
import {paintCells} from '../renderer.mjs'
import {palette as defaultPalette} from '../../ui/layouts/layout.mjs'
import {rasterPlan} from '../raster.mjs'
import {imageBudget, imageBytes} from '../video.mjs'

// On macOS Ghostty interprets Kitty pixels as Display P3 and cell colors as
// sRGB. Convert only the menu canvas, once per paint, in linear light.
// Both spaces use the sRGB transfer curve and D65 white point.
function imagePalette(theme, capabilities) {
  if (process.platform !== 'darwin' || capabilities?.multiplexer !== 'none' ||
      capabilities.terminal?.name?.toLowerCase() !== 'ghostty') return theme
  const [r,g,b] = Array.from(Buffer.from(theme.base.slice(1), 'hex'), byte => {
    const c = byte / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  const p3 = [
    0.822462 * r + 0.177538 * g,
    0.033194 * r + 0.966806 * g,
    0.017083 * r + 0.072397 * g + 0.910520 * b
  ]
  const base = '#' + Buffer.from(p3.map(c => Math.round(255 *
    (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055)))).toString('hex')
  return {...theme, base, inputBg:base}
}

// Preserve the bitmap's physical aspect, including at fractional zoom.
// Supports optional horizontal/vertical alignment so brand lockups stay flush.
export function imageBox(image,area,pane,limit = Infinity) {
  if (area.frame) {
    const full = imageBox(image, {...area, x:area.frame.x, width:area.frame.width, frame:undefined}, pane, limit)
    if (!full) return null
    const visLeft = Math.max(full.left, area.x)
    const visRight = Math.min(full.left + full.width, area.x + area.width)
    const visWidth = visRight - visLeft
    if (visWidth <= 0) return {hidden:true}
    if (visLeft === full.left && visWidth === full.width) return full
    const cropLeft = Math.round((visLeft - full.left) * full.size.width / full.width)
    const cropRight = Math.round((visRight - full.left) * full.size.width / full.width)
    const cropWidth = Math.min(full.size.width - cropLeft, cropRight - cropLeft)
    if (cropWidth <= 0) return {hidden:true}
    return {left:visLeft, top:full.top, width:visWidth, height:full.height, size:full.size,
      crop:{left:cropLeft, width:cropWidth}}
  }
  const cw = pane.protocol === 'blocks' ? 1 : pane.pixels.width/pane.columns
  const ch = pane.protocol === 'blocks' ? 2 : pane.pixels.height/pane.rows
  const ratio = (image.aspect ?? image.width/image.height)*ch/cw
  let width, height, size, placement
  // Each card keeps the same budget as its neighbors change. Sixel can
  // require a smaller cell rectangle even when the pane has ample room.
  for (let rows = area.height; ; rows = height - 1) {
    width = Math.min(area.width,Math.max(1,Math.round(rows*ratio)))
    height = Math.min(rows,Math.max(1,Math.round(width/ratio)))
    size = {width:Math.round(width*cw),height:Math.round(height*ch)}
    if (limit === Infinity || imageBytes(pane.protocol,size.width,size.height,area.transparent) <= limit) break
    // Kitty scales the uploaded bitmap to its cell rectangle. Keep that
    // rectangle fixed when a different selection leaves fewer bytes for art.
    if (pane.protocol === 'kitty') placement ??= {width,height}
    if (height <= 3 || !Number.isSafeInteger(height)) return null
  }
  if (placement) ({width,height} = placement)
  const left = area.align === 'left' ? area.x
    : area.align === 'right' ? area.x + (area.width - width)
    : area.x + Math.floor((area.width - width) / 2)
  const top = area.valign === 'top' ? area.y
    : area.valign === 'bottom' ? area.y + (area.height - height)
    : area.y + Math.floor((area.height - height) / 2)
  return {left,top,width,height,size}
}

function slicePixels(bytes, fullWidth, height, left, width) {
  const srcStride = fullWidth * 4, dstStride = width * 4, offset = left * 4
  const out = new Uint8Array(dstStride * height)
  for (let y = 0; y < height; y++) {
    const start = y * srcStride + offset
    out.set(bytes.subarray(start, start + dstStride), y * dstStride)
  }
  return out
}

function createImage(renderer, {image, bounds, size, smooth, crop, transparent}, protocol) {
  let surface, pool
  try {
    if (protocol === 'blocks') {
      const cells = gameCells(image.pixels, image.width, image.height)
      surface = new FrameBufferRenderable(renderer, {position:'absolute', ...bounds})
      paintCells(surface, fitCells(cells, bounds.width, bounds.height))
      renderer.root.add(surface)
      return {surface}
    }
    const upload = crop ? {width:crop.width, height:size.height} : size
    pool = new NativeImagePool({...upload, capacity:2, owner:renderer.nativeScene.resourceContext})
    const full = rasterPlan(image.width, image.height, size, smooth).render(image.pixels)
    const pixels = crop ? slicePixels(full, size.width, size.height, crop.left, crop.width) : full
    const published = pool.publishPixels(pixels, {format:'bgra8', alpha:transparent ? 'straight' : 'opaque'})
    if (!published) throw Error('Could not publish menu image.')
    try {
      surface = new ImageRenderable(renderer, {position:'absolute', ...bounds, fit:'fill', protocol})
      surface.source = published
    } finally { published.dispose() }
    renderer.root.add(surface)
    return {surface, pool}
  } catch (error) {
    surface?.destroy()
    pool?.dispose()
    throw error
  }
}

function retire({surface, pool}) {
  surface.destroy()
  pool?.dispose()
}

function sameBounds(a, b) {
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height
}

// Keep the submitted group until its replacement reaches the writer.
// Slot names can change while scrolling, so match content separately.
export function illustrations(renderer) {
  let current = [], pending
  function finish(submitted) {
    if (!pending) return
    if (submitted) {
      pending.departing.forEach(retire)
      current = pending.next
    } else {
      pending.added.forEach(retire)
      for (const {surface, bounds} of pending.moved) Object.assign(surface, bounds)
      for (const {surface} of pending.departing) surface.visible = true
    }
    pending = undefined
  }
  function clear() {
    finish(false)
    current.forEach(retire)
    current = []
  }
  function clearCells() {
    if (current.some(({surface}) => surface instanceof FrameBufferRenderable)) clear()
  }
  async function place(page, pane, frame) {
    const theme = page.palette ?? defaultPalette
    const art = Object.entries(page.art ?? {})
    const blocks = pane.protocol === 'blocks'
    if (blocks && page.labels) return false
    const budget = blocks ? null : imageBudget(pane)
    if (!blocks && (art.length || page.labels) && (!budget || budget.available <= 0)) return false
    const needsArt = page.labels || page.lettering || art.some(([id, area]) => (area.image ?? id) !== 'frame')
    const catalog = needsArt ? await import('../../ui/home-art.mjs') : null
    // OpenTUI clears cells under Kitty and Sixel images to the terminal default.
    // Only leave holes when that color is known to match. Never probe during a paint.
    const terminal = !blocks && renderer.paletteDetectionStatus === 'cached' && art.some(([,area]) => area.transparent)
      ? await renderer.getPalette({size:1}).catch(() => null) : null
    if (pending) throw Error('Finish the previous image submission first.')
    const {protocol} = pane
    const palette = needsArt && protocol === 'kitty' ? imagePalette(theme, renderer.capabilities) : theme
    const entries = []
    let bytes = 0
    // Reserve text first. Retina artwork can otherwise consume the entire
    // frame budget and make every label revert to a single terminal cell.
    for (const {runs,left,top,width,height} of page.labels ?? []) {
      const image = catalog.menuLine(runs,palette)
      if (!image) continue
      const size = {
        width:Math.min(image.width*3,Math.round(width*pane.pixels.width/pane.columns)),
        height:Math.min(image.height*3,Math.round(height*pane.pixels.height/pane.rows))
      }
      bytes += imageBytes(protocol,size.width,size.height)
      if (bytes > budget.available) return false
      entries.push({image,size,bounds:{left,top,width,height},content:JSON.stringify(['label',palette.base,runs,size])})
    }
    const slots = page.artSlots ?? art.length
    const share = slots && !blocks ? (budget.available-bytes)/slots : Infinity
    const ordered = art.some(([,area]) => area.frame)
      ? [...art].sort((a,b) => Number(!!a[1].frame) - Number(!!b[1].frame))
      : art
    for (const [id, slot] of ordered) {
      const area = slot.transparent && terminal?.defaultBackground !== theme.base.toLowerCase()
        ? {...slot, transparent:false} : slot
      const key = area.image ?? id
      const blockConsole = blocks && id.startsWith('console-')
      if (blocks && (area.frame || key === 'frame' || (key !== 'logo' && !blockConsole))) return false
      const image = key === 'frame' ? frame : catalog.menuArt(key,palette,area.transparent,blockConsole)
      if (!image) return false
      const box = imageBox(image, area, pane, area.card || page.labels ? share : Infinity)
      if (!box) return false
      if (box.hidden) continue
      const {size, crop, ...bounds} = box
      if (blocks) {
        if (bounds.left < 0 || bounds.top < 0 || bounds.left + bounds.width > pane.columns ||
            bounds.top + bounds.height > pane.rows) return false
        entries.push({image, bounds, content:JSON.stringify([protocol,image.id,bounds.width,bounds.height])})
        continue
      }
      const upload = crop ? {width:crop.width, height:size.height} : size
      const cost = imageBytes(protocol, upload.width, upload.height, area.transparent)
      if (bytes + cost > budget.available) {
        if (area.frame) continue
        return false
      }
      bytes += cost
      const smooth = !!(area.smooth ?? image.smooth) && size.width > image.width && size.height > image.height
      const content = image.id == null ? null : JSON.stringify([key === 'frame', image.id,
        image.width, image.height, size.width, size.height, smooth, protocol,
        ...(crop ? [crop.left, crop.width] : [])])
      entries.push({image, size, bounds, smooth, content, crop, transparent:area.transparent})
    }

    // Keep Home choices together. Blocks already has native rows underneath,
    // while Kitty can retry a smaller size before falling back to text.
    if (page.lettering) {
      const labels = []
      for (const {row, runs = page.lines[row], footer, subtitle, gap, ...bounds} of page.lettering) {
        const size = blocks ? {width:bounds.width, height:bounds.height * 2, blocks, gap}
          : {width:Math.round(bounds.width * pane.pixels.width / pane.columns),
            height:Math.round(bounds.height * pane.pixels.height / pane.rows)}
        if (!blocks) {
          bytes += imageBytes(protocol, size.width, size.height)
          if (bytes > budget.available) return false
        }
        const image = catalog.homeLine(runs, size, footer || subtitle, palette)
        if (!image) {
          if (!blocks) return false
          if (footer || subtitle) continue
          labels.length = 0
          break
        }
        labels.push({image, size, bounds, content:JSON.stringify([image.id, size, protocol])})
      }
      entries.push(...labels)
    }

    const departing = new Set(current), added = [], moved = [], next = []
    // Reserve unchanged placements first when two cards share artwork.
    for (const entry of entries) {
      const same = entry.content && current.find(item => departing.has(item) &&
        item.content === entry.content && sameBounds(item.bounds, entry.bounds))
      if (same) {
        entry.fixed = same
        departing.delete(same)
      }
    }
    pending = {departing, added, moved, next}
    try {
      for (const entry of entries) {
        const {bounds, content, fixed} = entry
        if (fixed) {
          next.push(fixed)
          continue
        }
        const prior = content && current.find(item => departing.has(item) && item.content === content)
        let resource
        if (prior) {
          departing.delete(prior)
          resource = prior
          moved.push(prior)
          Object.assign(resource.surface, bounds)
        } else {
          resource = createImage(renderer, entry, protocol)
          added.push(resource)
        }
        next.push({content, bounds, surface:resource.surface, pool:resource.pool})
      }
      for (const {surface} of departing) surface.visible = false
      return true
    } catch (error) {
      finish(false)
      throw error
    }
  }
  return {place, finish, clear, clearCells, get failed() {
    return (pending?.next ?? current).some(({surface}) => !!surface.loadError)
  }}
}
