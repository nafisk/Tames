import {field} from './src/diagnostics/field.mjs'
import {battle} from './src/diagnostics/battle.js'

const art = [field(),battle()]
const two = (a,b) => a===b ? [' ',a,b] : ['▀',a,b]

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
function hud(cells) {
  const ink='#203657', paper='#fbf4d2', shadow='#49767e', meter='#30bf82'
  const accent='#f58f43', base='#126681', txt='#fff8da', focus='#8decd1'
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
    rect(x+13,y+10,19,3,shadow)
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
export function makeCells(scene) {
  const pixels=art[scene]
  const cells=Array.from({length:pixels.length/2},(_,y)=>
    pixels[2*y].map((top,x)=>two(top,pixels[2*y+1][x])))
  if(scene===1)hud(cells)
  return cells
}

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

export function previewCells(scene,frames) {
  const cells=makeCells(scene)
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
