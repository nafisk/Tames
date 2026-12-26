import {test} from 'node:test'
import {equal, deepEqual, ok} from 'node:assert/strict'
import {fitCells} from '../../src/terminal/fallback.mjs'

const light = '#ffffff', dark = '#000000'
const cell = (a,b) => ['▀',a,b]
const solid = a => [' ',a,a]
const bits = ' ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█'
function unpack([glyph,fg,bg]) {
  const mask = bits.indexOf(glyph)
  ok(mask >= 0)
  return [1,2,4,8].map(bit => mask & bit ? fg : bg)
}

test('native grids are unchanged, including stylized glyphs', () => {
  for (const width of [120,240]) {
    const src = Array.from({length:width/3}, () => Array(width).fill(['░',light,dark]))
    equal(fitCells(src,width,width/3), src)
  }
})

test('all sixteen two-tone 2x2 patterns survive horizontal compression exactly', () => {
  for (let mask=0; mask<16; mask++) {
    const p = [1,2,4,8].map(bit => mask & bit ? light : dark)
    const src = [[cell(p[0],p[2]), ['▄',p[3],p[1]]]]
    deepEqual(unpack(fitCells(src,1,1)[0][0]), p)
  }
})

test('nearest enlargement works on half pixels, including a fractional step', () => {
  const red='#cc0000', blue='#0000cc'
  const src = [[cell(dark,light)], [cell(red,blue)]]
  deepEqual(fitCells(src,2,3), [
    [cell(dark,light),cell(dark,light)],
    [cell(light,red),cell(light,red)],
    [solid(blue),solid(blue)]
  ])
  deepEqual(fitCells([[cell(dark,light)]],2,2), [[solid(dark),solid(dark)],[solid(light),solid(light)]])
})

test('two-color fitting keeps a lone dark stroke distinct from three light tints', () => {
  const src = [[cell('#000020','#eeffee'),cell('#ffeeee','#eeeeff')]]
  deepEqual(unpack(fitCells(src,1,1)[0][0]), ['#000020','#f4f4f4','#f4f4f4','#f4f4f4'])
})

test('a thin horizontal line survives even when the nearest sample misses it', () => {
  const src = [[cell(dark,light),cell(dark,light)],[solid(light),solid(light)],[solid(light),solid(light)]]
  deepEqual(unpack(fitCells(src,1,1)[0][0]), ['#aaaaaa','#aaaaaa',light,light])
})

test('ASCII, shades and both colors are carried as whole cells', () => {
  const a=['@',light,dark], b=['▒',dark,light]
  deepEqual(fitCells([[a,b]],4,2), [[a,a,b,b],[a,a,b,b]])
  deepEqual(fitCells([[a,a,b,b]],2,1), [[a,b]])
})

test('solid color remains exact at odd, mixed and tiny sizes without changing the source', () => {
  const src = Array.from({length:7}, () => Array(19).fill(solid('#3fb08d')))
  const before = structuredClone(src)
  for (const [w,h] of [[1,1],[11,4],[28,3],[4,10],[2,2],[13,9]]) {
    const result = fitCells(src,w,h)
    equal(result.length,h)
    for (const row of result) {
      equal(row.length,w)
      for (const item of row) deepEqual(item,solid('#3fb08d'))
    }
  }
  deepEqual(src,before)
})
