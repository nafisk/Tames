// A software adapter may pad each row. Stride is measured in 32-bit pixels.
// The output never aliases the source or the last good copy used for repeats.
export function frameStream() {
  let previous
  function push({width, height, aspect, pixels, stride = width}) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 ||
        width > 4096 || height > 4096 || width * height > 4194304 ||
        !Number.isFinite(aspect) || aspect <= 0 || aspect > 64)
      throw RangeError('Invalid frame geometry')
    const changed = width !== previous?.width || height !== previous?.height
    const geometryChanged = changed || aspect !== previous?.aspect
    const duplicate = pixels === null
    if (duplicate && changed) {
      // A shape with different dimensions needs a complete new image.
      previous = undefined
      return {width, height, aspect, pixels: null, duplicate: false, geometryChanged}
    }
    let owned
    if (duplicate) owned = previous.pixels
    else {
      if (!(pixels instanceof Uint32Array) || !Number.isSafeInteger(stride) ||
          stride < width || stride > 262144 || pixels.length < (height - 1) * stride + width)
        throw RangeError('Invalid frame stride or buffer size')
      owned = new Uint32Array(width * height)
      for (let row = 0; row < height; row++) {
        const start = row * stride
        for (let x = 0; x < width; ++x)
          owned[row * width + x] = pixels[start + x] | 0xff000000
      }
    }
    previous = {width, height, aspect, pixels: owned}
    return {...previous, pixels: owned.slice(), duplicate, geometryChanged}
  }
  return {push, reset() { previous = undefined }}
}
