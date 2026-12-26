// Only the mGBA adapter translates logical buttons into libretro bits.
const ids = {b: 0, select: 2, start: 3, up: 4, down: 5, left: 6, right: 7, a: 8, l: 10, r: 11}

export function retroPad(buttons) {
  let bits = 0
  for (const button of buttons) {
    if (!Object.hasOwn(ids, button)) throw RangeError('Unknown GBA button')
    bits |= 1 << ids[button]
  }
  return bits
}
