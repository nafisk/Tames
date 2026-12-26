// A bit per quadrant, in reading order. A set bit uses the foreground.
const blocks = ' ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█'
const pixel = (cell, y) => cell[0] === '▀' ? cell[1 + (y & 1)]
  : cell[0] === '▄' ? cell[2 - (y & 1)] : cell[cell[0] === '█' ? 1 : 2]
const halves = (a, b) => [a === b ? ' ' : '▀', a, b]
const nearest = (i, from, to) => Math.floor((i + .5) * from / to)

// Nearest for magnification. For reduction, retain the contribution of even
// a one-pixel stroke between sample centers. Weights are exact overlap lengths.
function spans(from, to) {
  return Array.from({length: to}, (_, i) => {
    if (to >= from) return [nearest(i, from, to), 1]
    const start = i * from, end = start + from, taps = []
    for (let j = Math.floor(start / to); j * to < end; j++)
      taps.push(j, Math.min(end, (j + 1) * to) - Math.max(start, j * to))
    return taps
  })
}

function distance(a, b) {
  const r = (a >> 16) - (b >> 16)
  const g = ((a >> 8) & 255) - ((b >> 8) & 255)
  const blue = (a & 255) - (b & 255)
  return 2 * r * r + 4 * g * g + blue * blue
}

function pack(r, g, b, weight) {
  return (Math.round(r / weight) << 16) | (Math.round(g / weight) << 8) | Math.round(b / weight)
}

// For each of the seven distinct two-color splits, the error around the
// group mean is the sum of within-group pair distances divided by group size.
function quadrants(a, b, c, d, hex) {
  if (a === b && c === d) return halves(hex(a), hex(c))
  const ab = distance(a,b), ac = distance(a,c), ad = distance(a,d)
  const bc = distance(b,c), bd = distance(b,d), cd = distance(c,d)
  const errors = [(bc+bd+cd)/3, (ac+ad+cd)/3, (ab+bd+ad)/3, (ab+ac+bc)/3,
    (ab+cd)/2, (ac+bd)/2, (ad+bc)/2]
  const mask = [1,2,4,8,3,5,9][errors.indexOf(Math.min(...errors))]
  const colors = [a,b,c,d]
  function mean(bits) {
    let r=0, g=0, b=0, n=0
    for (let i=0; i<4; i++) {
      if (!(bits & (1 << i))) continue
      const p = colors[i]
      r += p >> 16
      g += (p >> 8) & 255
      b += p & 255
      n++
    }
    return hex(pack(r,g,b,n))
  }
  return [blocks[mask], mean(mask), mean(mask ^ 15)]
}

export function fitCells(source, width, height) {
  const h = source.length, w = source[0]?.length ?? 0
  if (width === w && height === h) return source
  if (!w || !h || height <= 0) return []
  if (width <= 0) return Array.from({length:height}, () => [])
  const split = width < w
  const xs = spans(w, split ? 2 * width : width), ys = spans(2 * h, 2 * height)
  const values = new Map(), names = new Map()
  function number(s) {
    let n = values.get(s)
    if (n === undefined) {
      n = parseInt(s.slice(1), 16)
      values.set(s, n)
      names.set(n, s)
    }
    return n
  }
  function hex(n) {
    if (!names.has(n)) names.set(n, '#' + n.toString(16).padStart(6, '0'))
    return names.get(n)
  }
  function sample(x, y) {
    let r=0, g=0, b=0, weight=0
    for (let j=0; j<y.length; j+=2) {
      const row = source[y[j] >> 1]
      for (let i=0; i<x.length; i+=2) {
        const p = number(pixel(row[x[i]], y[j]))
        const area = x[i+1] * y[j+1]
        r += (p >> 16) * area
        g += ((p >> 8) & 255) * area
        b += (p & 255) * area
        weight += area
      }
    }
    return pack(r,g,b,weight)
  }
  return Array.from({length:height}, (_, y) => {
    const row = source[nearest(y,h,height)], top = ys[2*y], bottom = ys[2*y+1]
    return Array.from({length:width}, (_, x) => {
      const cell = row[nearest(x,w,width)]
      // Keep text and patterned shades intact instead of treating them as pixels.
      if (!' ▀▄█'.includes(cell[0])) return cell
      if (!split && height >= h) {
        const col = xs[x][0]
        return halves(pixel(source[top[0] >> 1][col], top[0]), pixel(source[bottom[0] >> 1][col], bottom[0]))
      }
      if (!split) return halves(hex(sample(xs[x],top)), hex(sample(xs[x],bottom)))
      const left = xs[2*x], right = xs[2*x+1]
      return quadrants(sample(left,top), sample(right,top), sample(left,bottom), sample(right,bottom), hex)
    })
  })
}
