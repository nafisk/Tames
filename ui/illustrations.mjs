import {ImageRenderable, NativeImagePool} from '@opentui/core'
import {rasterPlan} from '../raster.mjs'
import {imageBytes,rendererLimit} from '../terminal/video.mjs'

// Preserve the bitmap's physical aspect, including at fractional zoom.
export function imageBox(image,area,pane) {
  const cw = pane.pixels.width/pane.columns, ch = pane.pixels.height/pane.rows
  const ratio = (image.aspect ?? image.width/image.height)*ch/cw
  const width = Math.min(area.width,Math.max(1,Math.round(area.height*ratio)))
  const height = Math.min(area.height,Math.max(1,Math.round(width/ratio)))
  const left = area.x+Math.floor((area.width-width)/2), top = area.y+Math.floor((area.height-height)/2)
  return {left,top,width,height,size:{width:Math.round(width*cw),height:Math.round(height*ch)}}
}

// A blank cartridge for an unplayed game, drawn locally at sprite scale.
function cartridge() {
  const pixels = new Uint32Array(80*56).fill(0xff0e171e)
  function rect(x,y,w,h,color) {
    for (let j=y;j<y+h;j++) pixels.fill(color,j*80+x,j*80+x+w)
  }
  rect(15,11,50,34,0xff263747)
  rect(13,11,54,4,0xff657786)
  rect(16,15,48,28,0xff405261)
  rect(21,18,38,21,0xff1f3041)
  rect(22,19,36,19,0xff92dfcb)
  rect(22,32,36,6,0xff4d9389)
  rect(31,25,18,3,0xff1f3041)
  rect(38,28,4,7,0xff1f3041)
  for (let x=23;x<58;x+=3) rect(x,43,2,2,0xffffbf6b)
  return {width:80,height:56,pixels}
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
    const images = page.art.frame ? {frame} : page.art.cartridge ? {cartridge:cartridge()} :
      (await import('./home-art.mjs')).homeArt
    for (const id of current.keys()) if (!Object.hasOwn(page.art,id)) { clear(); break }
    let bytes = 65536+64*page.columns*page.rows
    const entries = Object.entries(page.art).map(([id,area]) => {
      const image = images[id]
      const box = imageBox(image,area,pane)
      bytes += imageBytes(pane.protocol,box.size.width,box.size.height)
      return {id,box,image}
    })
    if (failed || bytes > Math.min(pane.capacity,rendererLimit)) return false
    for (const {id,box,image} of entries) {
      const {size,...bounds} = box
      const old = current.get(id)
      if (old?.size.width === size.width && old.size.height === size.height && old.key === image.id) {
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
      const frame = pool.publishPixels(pixels,{format:'bgra8',alpha:'opaque'})
      if (!frame) return false
      try { surface.source = frame } finally { frame.dispose() }
      renderer.root.add(surface)
    }
    return true
  }
  return {place,clear,get failed(){return failed}}
}
