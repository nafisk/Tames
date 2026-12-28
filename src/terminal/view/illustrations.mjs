import {ImageRenderable, NativeImagePool} from '@opentui/core'
import {palette} from '../../ui/layouts/layout.mjs'
import {rasterPlan} from '../raster.mjs'
import {imageBudget, imageBytes} from '../video.mjs'

// Preserve the bitmap's physical aspect, including at fractional zoom.
// Supports optional horizontal/vertical alignment so brand lockups stay flush.
export function imageBox(image,area,pane,limit = Infinity) {
  const cw = pane.pixels.width/pane.columns, ch = pane.pixels.height/pane.rows
  const ratio = (image.aspect ?? image.width/image.height)*ch/cw
  let width, height, size, placement
  // Each card keeps the same budget as its neighbors change. Sixel can
  // require a smaller cell rectangle even when the pane has ample room.
  for (let rows = area.height; ; rows = height - 1) {
    width = Math.min(area.width,Math.max(1,Math.round(rows*ratio)))
    height = Math.min(rows,Math.max(1,Math.round(width/ratio)))
    size = {width:Math.round(width*cw),height:Math.round(height*ch)}
    if (limit === Infinity || imageBytes(pane.protocol,size.width,size.height) <= limit) break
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

function createImage(renderer, image, bounds, size, smooth, protocol) {
  const pool = new NativeImagePool({...size, capacity:2, owner:renderer.nativeScene.resourceContext})
  let surface
  try {
    const pixels = rasterPlan(image.width, image.height, size, smooth).render(image.pixels)
    const published = pool.publishPixels(pixels, {format:'bgra8', alpha:'opaque'})
    if (!published) throw Error('Could not publish menu image.')
    try {
      surface = new ImageRenderable(renderer, {position:'absolute', ...bounds, fit:'fill', protocol})
      surface.source = published
    } finally { published.dispose() }
    renderer.root.add(surface)
    return {surface, pool}
  } catch (error) {
    surface?.destroy()
    pool.dispose()
    throw error
  }
}

function retire({surface, pool}) {
  surface.destroy()
  pool.dispose()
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
  async function place(page, pane, frame) {
    const art = Object.entries(page.art ?? {})
    const budget = imageBudget(pane)
    if ((art.length || page.labels) && (!budget || budget.available <= 0)) return false
    const needsArt = page.labels || art.some(([id, area]) => (area.image ?? id) !== 'frame')
    const catalog = needsArt ? await import('../../ui/home-art.mjs') : null
    if (pending) throw Error('Finish the previous image submission first.')
    const {protocol} = pane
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
      entries.push({image,size,bounds:{left,top,width,height},content:JSON.stringify(['label',runs,size])})
    }
    const share = art.length ? (budget.available-bytes)/art.length : 0
    for (const [id, area] of art) {
      const key = area.image ?? id
      const image = key === 'frame' ? frame : catalog.homeArt[key]
      if (!image) return false
      const box = imageBox(image, area, pane, area.card || page.labels ? share : Infinity)
      if (!box) return false
      const {size, ...bounds} = box
      bytes += imageBytes(protocol, size.width, size.height)
      if (bytes > budget.available) return false
      const smooth = !!(area.smooth ?? image.smooth) && size.width > image.width && size.height > image.height
      const content = image.id == null ? null : JSON.stringify([key === 'frame', image.id,
        image.width, image.height, size.width, size.height, smooth, protocol])
      entries.push({image, size, bounds, smooth, content})
    }

    // Either all Home rows use the same type treatment or all stay as text.
    if (page.lettering) {
      const labels = []
      for (const {row, footer, ...bounds} of page.lettering) {
        const size = {width:Math.round(bounds.width * pane.pixels.width / pane.columns),
          height:Math.round(bounds.height * pane.pixels.height / pane.rows)}
        bytes += imageBytes(protocol, size.width, size.height)
        if (bytes > budget.available) break
        const image = catalog.homeLine(page.lines[row], size, footer)
        if (!image) break
        labels.push({image, size, bounds, content:JSON.stringify([image.id, size, protocol])})
      }
      if (labels.length === page.lettering.length) entries.push(...labels)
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
      for (const {image, size, bounds, smooth, content, fixed} of entries) {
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
          resource = createImage(renderer, image, bounds, size, smooth, protocol)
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
  return {place, finish, clear, get failed() {
    return (pending?.next ?? current).some(({surface}) => !!surface.loadError)
  }}
}
