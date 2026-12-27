import {ImageRenderable, NativeImagePool} from '@opentui/core'
import {rasterPlan} from '../raster.mjs'
import {imageBytes,rendererLimit} from '../video.mjs'

// Preserve the bitmap's physical aspect, including at fractional zoom.
// Supports optional horizontal/vertical alignment so brand lockups stay flush.
export function imageBox(image,area,pane) {
  const cw = pane.pixels.width/pane.columns, ch = pane.pixels.height/pane.rows
  const ratio = (image.aspect ?? image.width/image.height)*ch/cw
  const width = Math.min(area.width,Math.max(1,Math.round(area.height*ratio)))
  const height = Math.min(area.height,Math.max(1,Math.round(width/ratio)))
  const left = area.align === 'left' ? area.x
    : area.align === 'right' ? area.x + (area.width - width)
    : area.x + Math.floor((area.width - width) / 2)
  const top = area.valign === 'top' ? area.y
    : area.valign === 'bottom' ? area.y + (area.height - height)
    : area.y + Math.floor((area.height - height) / 2)
  return {left,top,width,height,size:{width:Math.round(width*cw),height:Math.round(height*ch)}}
}

export function illustrations(renderer) {
  let current = new Map(), failed = false
  function clear() {
    for (const {surface,pool} of current.values()) {
      surface.destroy()
      pool.dispose()
    }
    current.clear()
    failed = false
  }
  async function place(page,pane,frame) {
    if (!page.art) { clear(); return true }
    const artEntries = Object.entries(page.art)
    const needsArt = artEntries.some(([id,area]) => (area.image ?? id) !== 'frame')
    const catalog = needsArt ? (await import('../../ui/home-art.mjs')).homeArt : null
    for (const id of current.keys()) if (!Object.hasOwn(page.art,id)) { clear(); break }
    let bytes = 65536+64*page.columns*page.rows
    const entries = artEntries.map(([id,area]) => {
      const key = area.image ?? id
      const image = key === 'frame' ? frame : catalog[key]
      if (!image) return null
      const box = imageBox(image,area,pane)
      bytes += imageBytes(pane.protocol,box.size.width,box.size.height)
      return {id,box,image}
    }).filter(Boolean)
    if (!entries.length) { clear(); return true }
    if (failed || bytes > Math.min(pane.capacity,rendererLimit)) return false
    for (const {id,box,image} of entries) {
      const {size,...bounds} = box
      const old = current.get(id)
      if (image.id != null && old?.size.width === size.width && old.size.height === size.height && old.key === image.id) {
        Object.assign(old.surface,bounds)
        continue
      }
      old?.surface.destroy()
      old?.pool.dispose()
      current.delete(id)
      const surface = new ImageRenderable(renderer,{position:'absolute',...bounds,fit:'fill',
        onError() { failed=true }})
      const pool = new NativeImagePool({...size,capacity:2,owner:renderer.nativeScene.resourceContext})
      current.set(id,{pool,surface,size,key:image.id})
      const pixels = rasterPlan(image.width,image.height,size,false).render(image.pixels)
      const published = pool.publishPixels(pixels,{format:'bgra8',alpha:'opaque'})
      if (!published) return false
      try { surface.source = published } finally { published.dispose() }
      renderer.root.add(surface)
    }
    return true
  }
  return {place,clear,get failed(){return failed}}
}
