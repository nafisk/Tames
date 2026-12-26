import {scale2x} from './scale2x.mjs'

// Compute the rational sample at each destination pixel center directly.
// Incremental floating point sampling can drift across an exact boundary.
function axis(from, to) {
  return Uint32Array.from({length: to}, (_, i) => Math.floor((2*i+1)*from / (2*to)))
}

export function rasterPlan(w, h, size, smooth, padding) {
  const {left=0, top=0, right=0, bottom=0} = padding ?? {}
  const width = size.width + left + right, height = size.height + top + bottom
  if (![w,h,size.width,size.height].every(n => Number.isSafeInteger(n) && n > 0) ||
      ![left,top,right,bottom].every(n => Number.isSafeInteger(n) && n >= 0) ||
      width * height > 1_500_000 || w*h > 4194304) throw RangeError('Raster exceeds the image budget.')
  const expanded = smooth ? new Uint32Array(w*h*4) : null
  const stride = smooth ? 2*w : w
  const xs = axis(stride, size.width)
  const ys = axis(smooth ? 2*h : h, size.height)
  const exact = !padding && !smooth && width === w && height === h
  const output = exact ? null : new Uint32Array(width*height).fill(0xff0e171e)
  const bytes = output && new Uint8Array(output.buffer)
  function render(source) {
    if (!(source instanceof Uint32Array) || source.length !== w*h) throw RangeError('Invalid raster source.')
    if (exact) return new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
    const pixels = expanded ? scale2x(source, w, expanded) : source
    for (let y = 0; y < ys.length; ++y) {
      const row = (top+y)*width + left
      if (y && ys[y] === ys[y-1]) {
        output.copyWithin(row, row-width, row-width+xs.length)
        continue
      }
      const start = ys[y] * stride
      for (let x = 0; x < xs.length; ++x) output[row+x] = pixels[start+xs[x]]
    }
    return bytes
  }
  return {width, height, render}
}
