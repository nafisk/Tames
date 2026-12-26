import {field} from './field.mjs'
import {battle} from './battle.js'

export const styles = ['Daylight','Sunset','Pocket','Midnight']
const art = [field(),battle()]
const rgb = color => [1,3,5].map(i=>parseInt(color.slice(i,i+2),16))
const hex = arr => '#'+arr.map(x=>Math.round(Math.max(0,Math.min(255,x))).toString(16).padStart(2,'0')).join('')
const mix = (a,b,t) => { const end=rgb(b);return hex(rgb(a).map((v,i)=>v*(1-t)+end[i]*t)) }
const lum = a => {let [r,g,b]=rgb(a);return .28*r+.58*g+.14*b}
const two = (a,b) => a===b ? [' ',a,b] : ['▀',a,b]
const dots = [[0,8,2,10],[12,4,14,6],[3,11,1,9],[15,7,13,5]]
const rank = (x,y) => (dots[y%4][x%4]+.5)/16
const pick=(x,y)=> Math.abs(Math.imul((x+11)*(y+29),6967)^(y*341359+x*5639))%100
const amber = ['#332642','#593353','#88415d','#bf5261','#eb7559','#ffb562','#ffdc85','#fff2be']
const plum = ['#292141','#42315a','#5d427a','#81528d','#bd699b','#f79694','#ffc696','#ffe9b2']
const jade = ['#292240','#3d3056','#46406a','#4f6676','#858959','#cfaa57','#ffce68','#ffed9d']
const water = ['#302142','#41305a','#544488','#7556a6','#9677bb','#ca8db9','#ffbbad','#ffefd7']
const gold = ['#2b1b3d','#592a52','#814464','#bc616f','#ed8260','#ffa56a','#ffce80','#fff1b0']
function duskRamp(color) {
  const [r,g,b]=rgb(color)
  return g>r*1.04&&g>b*1.08?jade : b>r*1.08&&g>r*1.07 ? water : b>r*1.1?plum : r>g*1.3?amber:gold
}
function dusk(c,x,y) {
  let ramp=duskRamp(c)
  let level = lum(c)/255*7.9-.48+(rank(x,y)-.5)*.7
  return ramp[Math.min(7,Math.max(0,Math.round(level)))]
}
// The shade characters replace flat areas, leaving edges for half-blocks.
function evening(a,b,x,y) {
  const one=dusk(a,x,2*y),other=dusk(b,x,2*y+1)
  if(a!==b||lum(a)<50) return two(one,other)
  if(one!==other) return [pick(x,y)<62?'░':'▒',mix(one,other,.8),mix(one,other,.18)]
  if(pick(x,y)<18) return ['░',mix(one,'#ffce93',.41),one]
  return two(one,other)
}
const lcd = ['#182f32','#3c6045','#8aa94d','#d9e976']
function pocket(c,x,y) {
  const tone=(lum(c)-35)/199*3+.1
  return lcd[Math.max(0, Math.min(3,Math.floor(tone+.5+(rank(x,y)-.5)*.78)))]
}
const nav='#0e112a', ice='#92ffec'
function nightColor(c){
  let [r,g,b]=rgb(c)
  if(g>r*1.06&&g>b*1.04)return '#53e69d'
  if(g>r*1.08&&b>r*1.08)return '#49d6fa'
  if(b>r&&b>g)return '#8397ff'
  if(r>1.3*g)return '#ff7795'
  if(r>g*1.03&&r>b*1.18)return '#ffcf7c'
  return '#effdd9'
}
function type(a,b,x,y) {
  const la=lum(a),lb=lum(b),s=(la+lb)/2,n=pick(x,y)
  const paint=nightColor(la>lb?a:b)
  const bg=mix(nav,paint,Math.max(0,(s-62)/158)*.29)
  if(Math.abs(la-lb)>72) return [la>lb?'▀':'▄',mix(nav,paint,Math.max(la,lb)/240),nav]
  if(s<57) return [' ',nav,nav]
  let ch='  .:;+=*oO#%@'[Math.max(0,Math.min(12,Math.floor((s-42)/17)))]
  if(a===b){
    const ramp=paint==='#53e69d'?' `.,:;++*%':paint==='#49d6fa'?'  .-~~=≈≋~':' .:;+x*o#%'
    const ix=Math.max(0,Math.min(9,Math.floor((s-64)/20)+(n%3)-1))
    ch=ramp[ix]
    if(s>165&&n<25)ch='.'
  }
  return [ch,mix(nav,paint,Math.min(1,.33+(s-44)/211)),bg]
}
const themes=[
  ['#203657','#fbf4d2','#fffef1','#49767e','#30bf82','#f58f43','#126681','#fff8da','#8decd1'],
  ['#322344','#ffdda1','#ffefb1','#9d605a','#e46058','#e78445','#492e68','#ffefb1','#ff9990'],
  [lcd[0],lcd[3],lcd[3],lcd[1],lcd[1],lcd[1],lcd[0],lcd[3],lcd[3]],
  ['#98e5df','#161c37','#eef8cd','#383260','#62ebb0','#ff8195','#11152e','#edf2d1',ice]
]
// Tiny 3x5 face. Each digit is a three-bit row, most significant bit on the left.
// Pack the lettering into terminal half-blocks to keep it readable at gallery size.
const typeface={
  A:'25755',B:'65656',C:'34443',D:'65556',E:'74647',F:'74644',
  G:'34553',H:'55755',I:'72227',J:'11152',K:'55655',L:'44447',
  M:'57755',N:'57775',O:'25552',P:'65644',Q:'25573',R:'65655',
  S:'34216',T:'72222',U:'55557',V:'55552',v:'00552',W:'55775',X:'55255',Y:'55222',Z:'71247',
  0:'75557',1:'26227',2:'71247',3:'71317',4:'55711',5:'74617',6:'34757',
  7:'71122',8:'75757',9:'75716','/':'11244','?':'61202',' ':'00000'
}
function hud(cells,style) {
  const [ink,paper,,shadow,meter,accent,base,txt,focus]=themes[style]
  const px=Array.from({length:80},()=>[])
  const rect=(x,y,w,h,c)=>{for(let j=y;j<y+h;j++)for(let i=x;i<x+w;i++)px[j][i]=c}
  function label(x,y,str,c){
    for(const char of str){
      const wide={W:[17,17,21,21,10],M:[17,27,21,17,17],N:[9,13,11,9,9],G:[7,8,11,9,7]}[char]
      if(wide){
        const width=char==='W'||char==='M'?5:4
        for(let j=0;j<5;j++)for(let i=0;i<width;i++)if(wide[j]&(1<<(width-1-i)))px[y+j][x+i]=c
        x+=width+1
        continue
      }
      const stamp=typeface[char]
      for(let j=0;j<5;j++)for(let i=0;i<3;i++) if(stamp[j]&(4>>i))px[y+j][x+i]=c
      x+=4
    }
  }
  function panel(x,y,w,h,bg,border) {
    rect(x,y,w,h,border)
    rect(x+1,y+1,w-2,h-2,bg)
    for (const a of [x+1,x+w-2]) for (const b of [y+1,y+h-2]) px[b][a]=border
  }
  function status(x,y,name,lv,count,max){
    const w=57
    rect(x+2,y+2,w,16,shadow)
    panel(x,y,w,16,paper,ink)
    label(x+3,y+2,name,ink)
    label(x+39,y+2,'Lv'+lv,ink)
    label(x+3,y+9,'HP',ink)
    rect(x+12,y+9,21,5,ink)
    rect(x+13,y+10,19,3,style===2?lcd[2]:shadow)
    rect(x+13,y+10,Math.round(count/max*19),3,count/max<.5?accent:meter)
    label(x+35,y+9,count+'/'+max,ink)
  }
  status(2,4,'BUDCLAW',14,22,46)
  status(59,42,'SAILPUP',16,43,51)
  panel(0,62,63,18,base,ink)
  label(5,65,'WHAT WILL',txt)
  label(5,72,'SAILPUP DO?',focus)
  panel(62,62,58,18,paper,ink)
  for(const [j,w] of [1,2,3,2,1].entries())rect(66,65+j,w,1,ink)
  label(71,65,'FIGHT',ink)
  label(98,65,'BAG',ink)
  label(71,72,'TEAM',ink)
  label(98,72,'RUN',ink)
  for(let y=0;y<40;y++)for(let x=0;x<120;x++){
    if(px[2*y][x])cells[y][x]=two(px[2*y][x],px[2*y+1][x])
  }
}
function render(style,p) {
  return Array.from({length:p.length/2},(_,y)=>Array.from({length:p[0].length},(_,x)=>{
    const a=p[2*y][x],b=p[2*y+1][x]
    switch(style){
      case 0:return two(a,b)
      case 1:return evening(a,b,x,y)
      case 2:return two(pocket(a,x,2*y),pocket(b,x,2*y+1))
      case 3:{
        // Keep saturated objects recognizable against the field of terminal glyphs.
        const neon=c=>{
          const [r,g,b]=rgb(c)
          if(lum(c)<64)return nav
          if(r>g*1.24&&r>b*1.05 || b>g*1.22&&b>r*1.25)
            return mix(nav,nightColor(c),Math.min(1,lum(c)/205))
        }
        let top=neon(a),bottom=neon(b)
        if(top&&bottom&&top!==bottom)return two(top,bottom)
        if(top&&top!==nav&&bottom===top) return ['▒',mix(top,'#ffffff',.2),mix(nav,top,.43)]
        return type(a,b,x,y)
      }
    }
  }))
}
export function makeCells(style,scene) {
  const cells=render(style,art[scene])
  if(scene===1)hud(cells,style)
  return cells
}

// Map GBA colors to the two dithered palettes before enlargement. Reuse
// their 4x4 patterns across frames, keyed by palette, pixel and dither phase.
export function pixelFilter() {
  const output = new Uint32Array(240*160)
  const bytes = new Uint8Array(output.buffer)
  const colors = new Map()
  return (style, pixels) => {
    const shade = style === 1 ? dusk : pocket
    for (let i=0; i<pixels.length; i++) {
      const x=i%240, y=Math.floor(i/240), color=pixels[i]
      const key=(color<<5) | ((style-1)<<4) | dots[y&3][x&3]
      let value=colors.get(key)
      if (value===undefined) {
        if (colors.size >= 65536) colors.clear()
        const c='#'+color.toString(16).padStart(6,'0')
        value=parseInt(shade(c,x,y).slice(1),16)
        colors.set(key,value)
      }
      output[i]=value
    }
    return bytes
  }
}

// Always start with the complete frame. The cell adapter handles sizing once.
export function gameCells(style,pixels) {
  const cache=new Map()
  const rows=[]
  for(let y=0;y<160;y++) {
    const row=[]
    for(let x=0;x<240;x++) {
      const color=pixels[240*y+x]
      if(!cache.has(color))cache.set(color,'#'+color.toString(16).padStart(6,'0'))
      row.push(cache.get(color))
    }
    rows.push(row)
  }
  return render(style,rows)
}

export function previewCells(style,scene,frames) {
  const cells=makeCells(style,scene)
  const tick=Math.floor(frames/12)
  if(!scene){
    for(const [x,y] of [[90,11],[96,13],[106,16],[103,28],[96,31],[85,35],[104,37]]) {
      const drift=[0,1,2,1,0,-1,-2,-1][(tick+y)%8]
      cells[y].splice(x+2+drift,6,...cells[y].slice(x+2,x+8))
    }
  } else {
    for (const [x,y] of [[66,3],[101,5],[51,15],[56,17]]) {
      if ((tick+x)%9<3)for (const row of [cells[y],cells[y+1]])row.splice(x,3,...row.slice(x-3,x))
    }
  }
  return cells
}
