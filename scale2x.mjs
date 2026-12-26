// Scale2x geometry from https://www.scale2x.it/algorithm . Keep straight
// strokes intact. At a corner, adjacent neighbors can extend their shared
// color into a quarter of the center pixel. Clamp samples at screen edges.
export function scale2x(source, width, output = new Uint32Array(source.length * 4)) {
  if (!Number.isInteger(width) || width < 1 || source.length % width || output.length !== 4 * source.length)
    throw new RangeError('Scale2x needs whole rows and a double-size output')
  const stride = 2 * width
  for (let row = 0; row < source.length; row += width) {
    const north = Math.max(0, row - width)
    const south = Math.min(source.length - width, row + width)
    for (let x = 0; x < width; x++) {
      const i = row + x, j = 4 * row + 2 * x
      const center = source[i]
      const up = source[north + x], down = source[south + x]
      const left = x ? source[i - 1] : center
      const right = x + 1 < width ? source[i + 1] : center
      const corner = up !== down && left !== right
      output[j] = corner && up === left ? up : center
      output[j + 1] = corner && up === right ? up : center
      output[j + stride] = corner && down === left ? down : center
      output[j + stride + 1] = corner && down === right ? down : center
    }
  }
  return output
}
