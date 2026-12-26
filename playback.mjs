// Libretro RetroPad IDs. The engine samples all held buttons together.
const buttons = {z:0, backspace:2, return:3, up:4, down:5, left:6, right:7, x:8, a:10, s:11}
export const normalFps = 16777216 / 280896

export function playback({fps=normalFps, start=0, now=performance.now.bind(performance), run=()=>{}}={}) {
  let frames=start, last=now(), fraction=0
  const held=new Map()
  const speed=()=>held.has('space')?4:1
  function tick() {
    const time=now()
    // Discard extended stalls (sleep, debugger stops). Split legacy key timeouts
    // at their actual expiry so a delayed tick never latches fast-forward.
    last=Math.max(last,time-150)
    while(last<time) {
      let end=time, pad=0
      for(const [name,expiry] of held) {
        if (expiry<=last) { held.delete(name); continue }
        end=Math.min(end,expiry)
        if (Object.hasOwn(buttons,name)) pad|=1<<buttons[name]
      }
      const rate=speed()
      fraction+=(end-last)*fps*rate/1000
      const steps=Math.floor(fraction)
      if (steps>0) run(steps,pad,rate)
      fraction-=steps
      frames+=steps
      last=end
    }
    for (const [name,expiry] of held) if (expiry<=time) held.delete(name)
  }
  function key(event,down) {
    const {name,source}=event
    if(name!=='space' && !Object.hasOwn(buttons,name)) return
    tick()
    if(!down)held.delete(name)
    else if(!event.repeated || held.has(name))
      held.set(name,source==='kitty'?Infinity:now()+150)
  }
  function reset() {
    held.clear()
    last=now()
  }
  return {tick,key,reset,speed,get frames(){return frames}}
}
