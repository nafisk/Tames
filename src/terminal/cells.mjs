const two = (a,b) => a===b ? [' ',a,b] : ['▀',a,b]

// Pack the original upper and lower pixels into each half-block cell.
export function gameCells(pixels, width=240, height=160) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
      width <= 0 || height <= 0 || pixels.length !== width * height)
    throw RangeError('Invalid game pixels.')
  const colors=new Map()
  function hex(value) {
    value &= 0xffffff
    if(!colors.has(value))colors.set(value,'#'+value.toString(16).padStart(6,'0'))
    return colors.get(value)
  }
  return Array.from({length:Math.ceil(height/2)},(_,y)=>Array.from({length:width},(_,x)=>{
    const top=2*y*width+x
    return two(hex(pixels[top]),hex(pixels[top+width] ?? pixels[top]))
  }))
}
