import {defaultPalette} from '../contracts/themes.mjs'
import {consoleDrawings} from './console-art.mjs'

// The original Tames pixel artwork, drawn into native-size pixel buffers.
// Keep all artwork local and independent of game files and emulation.
// Background key pixel for built-in sprites; menuArt clears it or fills it with the theme base.
const BG = 0xff0e171e
const pixel = color => 0xff000000 + Number.parseInt(color.slice(1),16)

function drawing(w,h,seed=12028,base){
  const pixels = new Uint32Array(w*h).fill(base ? pixel(base) : BG)
  const canvas = {width:w,height:h,pixels}
  function rect(x,y,a,b,color) {
    const left = Math.round(x), top = Math.round(y)
    const end = Math.min(w,left+Math.round(a))
    if (end<=0 || left>=end || a<=0 || b<=0) return
    const ink = typeof color === 'number' ? color : pixel(color)
    for (let row=Math.max(0,top);row<Math.min(h,top+Math.round(b));++row)
      pixels.fill(ink,row*w+Math.max(0,left),row*w+end)
  }
  function blit(image,x,y,width=image.width,height=image.height) {
    for(let j=0;j<height && y+j<h;j++) for(let i=0;i<width && x+i<w;i++){
      if (x+i<0 || y+j<0) continue
      const u = Math.floor((i+0.5)*image.width/width)
      const v = Math.floor((j+0.5)*image.height/height)
      pixels[(y+j)*w+x+i] = image.pixels[v*image.width+u]
    }
  }
  const rnd=n=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)>>>8)%n;
  const dot=(x,y,c)=>rect(x,y,1,1,c);
  function oval(x,y,u,v,c){ for(let j=-v;j<=v;j++) {
    let d=Math.round(u*Math.sqrt(1-(j/(v+.28))**2));rect(x-d,y+j,2*d+1,1,c)
  }}
  function bevel(x,y,a,b,k,c) {
    for(let j=0;j<b;j++){let d=Math.max(k-Math.min(j,b-1-j),0);rect(x+d,y+j,a-2*d,1,c)}
  }
  function line(x,y,x2,y2,c){
    let n=Math.max(1,Math.abs(x2-x),Math.abs(y2-y));for(let i=0;i<=n;i++)dot(x+(x2-x)*i/n,y+(y2-y)*i/n,c)
  }
  function sprite(x,y,pal,rows){
    rows.forEach((r,j)=>[...r].forEach((k,i)=>{if(pal[k])dot(x+i,y+j,pal[k])}))
  }
  function gleam(x,y,n,col){rect(x-n,y,n*2+1,1,col);rect(x,y-n,1,n*2+1,col);if(n>2)rect(x-1,y-1,3,3,col)}
  return {canvas,blit,rnd,rect,dot,oval,bevel,line,sprite,gleam}
}

function vista(){
  const {canvas,rect,oval,rnd,dot,gleam}=drawing(96,64)
  const sky=['#2f2f76','#484290','#6852a0','#8864b3','#b375b1','#e386a1','#ffa184','#ffbf7d','#ffcf88']
  for(let i=0;i<=40;i++)rect(0,i,96,1,sky[Math.min(8,Math.floor(i/4.5))])
  for(let i=0;i<46;i++)dot(rnd(96),rnd(18),['#d39bd3','#7f75ce','#fffad9'][rnd(3)])
  gleam(12,10,1,'#fff6cb');gleam(81,7,1,'#f8ddc6')
  oval(61,26,11,11,'#ffcf88');oval(61,26,10,10,'#ffec9e');oval(61,26,9,9,'#fff7c0')
  for(const [x,y,l] of [[56,29,28],[0,18,35],[4,20,12],[30,15,11],[35,13,9],[79,18,17],[72,20,18],[18,24,38],[63,32,13],[33,28,18]]){
    rect(x,y,l,1,y>23?'#ffba7f':'#f395a8');rect(x+l*.3,y-1,Math.round(l*.5),1,y>23?'#ffd790':'#ffae9a')
  }
  for(const [k,base,depth,col,lit] of [[0,28,4,'#a163a7','#dc84ac'],[2,33,6,'#644194','#9354a2'],[4,39,7,'#35337b','#58449a']]){
    let last=35
    for(let x=0;x<96;x++){
      let y=Math.round(base+Math.sin(x*.08+k)*2+Math.cos(x*.24-k)*2+(1-Math.min(1,Math.abs(x-58)/35))*depth+rnd(2))
      rect(x,y,1,48-y,col);if((x<55&&y>=last)||(x>55&&y<last))rect(x,y,1,1+rnd(3),lit)
      last=y
    }
  }
  rect(0,42,96,22,'#6155aa');rect(0,42,96,4,'#ba71b5');rect(0,46,96,4,'#925db0')
  for(let i=0;i<110;i++)rect(rnd(96),42+rnd(18),1+rnd(7),1,['#9b6bb5','#de87b6','#574998'][rnd(3)])
  for(let i=0;i<15;i++){let l=Math.max(2,27-i*2+rnd(6));rect(58-l*.5+rnd(6),42+i,l,1,i<4?'#ffe8a2':i<9?'#ffb780':'#da7d9d')}
  for(const [x,y] of [[36,46],[53,49],[71,43]])gleam(x,y,1,'#fff2af')
  function pine(x,y,h,c){rect(x,y-h,1,h,c);for(let i=3;i<h-2;i++){const r=Math.max(0,Math.floor(i*.23)-(i%5===0?2:0));rect(x-r,y-h+i,2*r+1,1,c)}}
  for(let x=0;x<96;x++) {
    const y=Math.floor(42+Math.min(x,100-x)*.42+rnd(2));rect(x,y,1,68-y,'#272456')
    if(rnd(3)===0)pine(x,y+2,5+rnd(8),'#272456')
  }
  for(let x=0;x<96;x+=3) if(x<34||x>73)pine(x,x<34?44+x*.45:44+(100-x)*.4,8+rnd(11),'#1e2050')
  for(let x=0;x<96;x++){
    const y=Math.floor(53+Math.min(x,100-x)*.22+rnd(2));rect(x,y,1,68-y,'#181933')
    if(x%5===0)pine(x,y+1,(x>30&&x<75?4+rnd(5):12+rnd(14)),'#181933')
  }
  pine(9,59,36,'#12162c');pine(24,64,24,'#12162c');pine(89,63,34,'#12162c')
  return canvas
}

function handheld(){
  const {canvas,rect,dot,rnd,oval,line,bevel,gleam}=drawing(230,164)
  const ink='#080c1b',face='#9c97fa',edge='#eae2ff',white='#fff6e4',aqua='#78f3c3'
  for(let i=0;i<195;i++){
    let x=rnd(224)+3,y=rnd(149)+6
    if(Math.abs((x-115)/112)**2+Math.abs((y-80)/79)**2<.99)
      dot(x,y,['#363656','#242746','#584776','#293453','#6661a2'][rnd(5)])
  }
  for(const [x,y,n,c] of [[12,65,2,'#646aa4'],[216,112,2,aqua],[37,34,3,aqua],[190,22,2,'#afa3ff'],[68,143,2,'#c8baff'],[158,142,1,'#fff1b2'],[114,17,2,'#f4cd7b'],[29,117,2,'#ffce80'],[213,47,3,'#ffe692'],[18,91,1,white],[178,137,2,'#817eca'],[85,26,1,'#c7beff'],[16,48,1,'#766dd4'],[193,120,1,'#eee9fc'],[56,25,1,'#fff5db']])gleam(x,y,n,c)
  function meteor(x,y,c){for(let i=0;i<8;i++)rect(x+2*i,y-i,2,1,i<2?c:i<5?'#56598f':'#303654');dot(x-1,y+1,c)}
  meteor(50,22,edge);meteor(173,32,'#b9a9ff');meteor(93,147,'#99eada')
  oval(116,138,58,3,'#141d30');oval(116,138,44,2,'#1b253e')
  function shell(dx,dy,w,col) {
    for(let i=0;i<88;i++){
      const t=i>53?i-53:0
      let v=i<6?29-i*3:i<12?12-(i-6):i<19?6-Math.floor((i-12)*.7):i<54?1:Math.round(1+Math.pow(t/34,2)*8)
      if(i>77)v+=Math.floor((i-77)*.9)
      if(i>82)v+=i-82
      const length=89-v-w
      let x=115-length+dx,y=36+i+dy
      if(i>80){let gap=45+(i-81)*3;rect(x,y,length-gap,1,col);rect(115+gap+dx,y,length-gap+1,1,col)}
      else rect(x,y,length*2+1,1,col)
    }
  }
  for(const x of [40,151]){
    bevel(x,34,39,15,4,ink);bevel(x+2,35,35,11,3,'#666193')
    bevel(x+3,35,33,6,2,'#f9e6ff');rect(x+6,36,27,1,white)
    for(let j=0;j<5;j++)rect(x+8+j*4,37,2,3,'#bab2e3')
  }
  shell(0,6,-2,ink);shell(0,2,-2,ink);shell(0,5,0,'#45416d');shell(0,3,0,'#7770bd')
  shell(0,0,0,edge);shell(0,2,1,'#bfbaff');shell(0,4,2,'#8a81dd');shell(0,4,3,face)
  for(const i of [0,1]){
    let x=i?182:30
    for(let k=0;k<3;k++)rect(x+3,k+89,16-k*4,1,k===0?'#7066ba':'#b3adff')
  }
  bevel(58,38,114,84,7,'#c3b6ff');bevel(58,37,114,84,7,'#403b71')
  bevel(59,37,112,83,6,'#1d213d');bevel(60,38,110,81,6,'#2c3053')
  bevel(64,41,102,70,2,'#45456d');bevel(64,40,102,70,2,'#101629')
  for(let i=0;i<3;i++){let c=[aqua,edge,'#a99dea'][i];line(109+4*i,116,111+4*i,113,c);line(110+4*i,116,112+4*i,113,c)}
  const plus=(x,y,c)=>{bevel(x+7,y,8,22,1,c);bevel(x,y+7,22,8,1,c)}
  oval(43,74,14,14,'#b7adfc');oval(43,73,14,14,'#7971c2')
  plus(32,64,'#433b73');plus(32,62,ink);plus(32,61,'#24283f')
  rect(40,62,6,20,'#44466a');rect(33,69,20,6,'#44466a');rect(40,62,6,1,'#8881a8');rect(33,69,6,1,'#8881a8');rect(47,69,6,1,'#8881a8')
  oval(43,72,3,3,'#303353');rect(41,74,5,1,'#60608c')
  for(const [x,y] of [[181,77],[195,68]]){
    oval(x,y+1,7,7,'#cbc0ff');oval(x,y,7,7,'#7063b8');oval(x,y+1,6,6,'#383253')
    oval(x,y,6,6,'#1f203c');oval(x,y-1,5,5,'#ae3568');oval(x,y-2,5,4,'#fb6178');oval(x-1,y-3,4,3,'#ff8690')
    rect(x-2,y-5,4,1,'#ffd7ca');dot(x-3,y-4,white)
  }
  bevel(177,52,7,4,1,'#42528f');rect(178,53,5,2,aqua);rect(179,53,2,1,white)
  for(let j=0;j<6;j++){let x=177+3*j,y=97-j;rect(x+1,y,1,8,'#c3b6ff');rect(x,y+1,1,6,'#4a4985')}
  for(let j=0;j<2;j++){let y=91+j*7;bevel(44,y,10,5,2,'#c8bdff');bevel(44,y-1,10,5,2,'#514884');bevel(45,y-1,8,3,1,'#30304e');rect(46,y-1,6,1,'#8279b7')}
  return canvas
}

// One pair of rows per terminal cell at native size.
function gbaBlocks(){
  const {canvas,rect,bevel,gleam,sprite}=drawing(48,32)
  const ink='#11132e',shade='#554691',mid='#796ad1',shell='#a499ff',lit='#e9e4ff'
  gleam(3,3,1,'#83f2d6');gleam(44,27,1,'#ffe59c')
  for(const x of [6,34]){
    bevel(x,3,8,5,1,ink);rect(x+1,4,6,2,lit)
    bevel(x,22,8,7,2,ink);bevel(x+1,22,6,6,1,shade)
  }
  bevel(1,5,46,22,5,ink);bevel(2,6,44,20,4,shade)
  bevel(2,6,44,18,4,lit);bevel(3,7,42,18,4,mid);bevel(3,7,42,16,4,shell)
  rect(12,4,24,2,ink);rect(13,5,22,2,lit)
  bevel(12,6,24,20,2,ink);bevel(13,7,22,18,1,'#302e55')
  rect(14,8,20,14,'#70caff')
  sprite(14,8,{
    w:'#fffce0',h:'#90e7dc',g:'#91d957',G:'#4ba963',t:'#227664',l:'#42bb74',
    b:'#693f49',r:'#ea5147',R:'#ae3549',y:'#ffe29a',p:'#ffca74'
  },[
    '....................',
    '.......www..........',
    '......wwwww.........',
    '...lll.........b....',
    '..lllll.....rrrb....',
    '.llllltt...rrrrrr...',
    '.llttttt..rrrrrrrr.h',
    'h.ttttt..RRRRRRRRRRh',
    'hhhbbhhhhhywwyyyyyhh',
    'gggbbgggggywwybbyygg',
    'gggbbgggggyyyybbyygg',
    'ggggggggggggggppgggg',
    'GGGGgggggggggpppgggg',
    'GGGGGGGGGGGGppppGGGG'
  ])
  rect(22,23,4,1,lit)
  rect(6,11,3,8,shade);rect(4,13,7,4,shade)
  rect(6,10,3,7,ink);rect(4,12,7,3,ink)
  rect(6,10,3,1,'#494469');rect(4,12,7,1,'#494469')
  for(const y of [19,21])rect(8,y,3,1,shade)
  rect(37,9,2,1,'#66ffd0')
  for(const [x,y] of [[36,14],[41,11]]){
    bevel(x,y,5,6,1,shade);bevel(x,y,5,5,1,ink)
    rect(x+1,y+1,3,3,'#ff586f');rect(x+1,y+1,2,1,'#ffb59e')
  }
  for(const x of [38,40,42])rect(x,21-(x-38)/2,1,3,shade)
  return canvas
}

function nesBlocks(){
  const {canvas,rect,bevel}=drawing(48,32)
  const ink='#101022',black='#252537',slate='#535467',gray='#9796a5',bone='#dedbd4',lit='#fff9ea'
  // The vent strip widens toward the front and continues down to the ports.
  rect(6,3,36,1,ink)
  for(let i=0;i<10;i++){
    const x=5-Math.floor(i/3),y=4+i
    rect(x,y,48-2*x,1,ink);rect(x+1,y,46-2*x,1,lit)
    if(i)rect(x+2,y,44-2*x,1,bone)
    rect(46-x,y,1,1,gray)
    rect(29+Math.floor(i/5),y,9+Math.floor(i/3),1,i%3===1?slate:black)
  }
  bevel(2,13,44,16,1,ink);rect(3,13,42,14,gray)
  rect(3,13,42,7,bone);rect(3,13,42,1,lit)
  rect(3,20,42,2,black);rect(30,13,12,14,black);rect(30,13,12,1,slate)
  rect(5,13,23,7,slate);rect(6,14,21,5,lit);rect(6,18,21,1,'#bcb9bc')
  bevel(12,17,9,4,1,black);rect(13,18,7,1,ink)
  rect(5,23,4,3,slate);rect(6,23,2,2,'#ff393f')
  for(const x of [10,17]){
    rect(x,22,6,5,slate);rect(x+1,23,4,2,bone);rect(x+1,23,4,1,lit)
  }
  for(const x of [31,37]){
    bevel(x,21,4,6,1,ink);rect(x+1,22,2,4,slate)
    rect(x+1,23,2,1,ink);rect(x+1,25,2,1,ink)
  }
  return canvas
}

function village(){
  const {canvas,rect:box,dot,rnd,oval,line,sprite,bevel,gleam}=drawing(240,160,33712)
  const ink='#1c3349',dirt='#f6c479',sand='#ffe1a2',light='#fff2bf',grass='#95dc69',lime='#c6ee70',leaf='#54bd64',shadow='#379d67',deep='#19535b',wood='#8a4440',cream='#fff5cb',rock='#486587',teal='#3dd6c4',sea='#2199ba',foam='#deffea'
  box(0,0,240,160,grass)
  for(let y=0;y<160;y++)for(let x=0;x<184;x++){
    let v=Math.sin(x*.125+y*.04)+Math.sin(y*.25-x*.05)+Math.cos(y*.41-x*.09)
    if(v>1.1)dot(x,y,'#a6e46a')
    if(v<-1.1)dot(x,y,'#83d669')
    if(!rnd(20))dot(x,y,[lime,leaf,'#7bce5a'][rnd(3)])
  }
  for(let i=0;i<255;i++){
    const x=rnd(181),y=rnd(160)
    sprite(x,y,{l:lime,m:leaf,s:shadow},['l..l','m.m.','.m..'])
    dot(x+3,y+3,lime)
  }
  for(let y=0;y<160;y++)for(let x=0;x<=186;x++){
    let d=Math.min(
      y>56&&y<99?Math.abs(x-63-Math.max(0,y-77)*.31)-10:99,
      x>60?Math.abs(y-(94+1.3*Math.sin((x-72)*.09)))-10:99,
      y>93?Math.abs(x-(116-26*Math.sin(Math.min(1,(y-93)*.026)*1.6)))-11:99)
    d+=rnd(8)*.12
    if(d<3)dot(x,y,d>2.15?'#88c653':d>1.35?'#d4bc68':d>0?dirt:rnd(45)?sand:'#f7cf81')
  }
  for(let i=0;i<245;i++){
    const x=48+rnd(139),y=69+rnd(91)
    if(((canvas.pixels[y*240+x]>>>8)&255)===225){let l=1+rnd(4);box(x,y,l,1,i%3===0?light:dirt);if(i%3!==0)box(x,y+1,l-1,1,light)}
  }
  const bank=[]
  for(let y=0;y<160;y++){
    let b=170+Math.round(4*Math.sin(y*.09)+3*Math.cos(y*.14)-Math.max(0,y-97)*.3+.25*Math.sin(y*1.5))
    bank.push(b)
    for(let x=b-4;x<240;x++){
      let d=x-b
      const edge=['#c3ec77','#52b461','#326553','#236063','#9d604a','#da8c4d','#f5b75e','#be7347','#804449','#855358','#3d5560','#1e7895','#249eac',foam,'#9bfcdf','#60e8d6']
      const n=Math.sin(y*.16+x*.05)+Math.sin(y*.47-x*.13)
      const col=d<=11?edge[d+4]:d<16||n>1.6?'#37cfcb':d<20||n>0?'#21bdc8':'#17a9c4'
      dot(x,y,col)
    }
    if(y%4<2){box(b+3,y,2,1,'#ed9856');dot(b+2,y,'#ffd473')}
  }
  for(let i=0;i<332;i++){
    let y=rnd(160),x=bank[y]+12+rnd(74),l=1+rnd(7)
    const col=[sea,'#31c9cb','#54dfd3','#1ea5bb','#79f4de','#1eaeb6'][rnd(6)]
    box(x,y,l,1,col);if(!rnd(4))box(x+3,y+1,2,1,col)
  }
  for(const [x,y] of [[196,63],[232,49],[213,55],[231,74],[182,123],[213,128],[203,144],[227,157],[167,149],[178,137],[200,113]]){box(x-4,y,10,1,'#7bf3e9');box(x+4,y-1,4,1,foam);gleam(x,y,1,cream)}
  for(let x=165;x<240;x++){
    let u=x%10,y=24+Math.round(Math.sin(x*.33)*2)
    box(x,0,1,y+6,'#218a9c');box(x,0,1,y+4,ink)
    box(x,0,1,y+2,[deep,'#356678','#3f7782','#639190','#598282','#508387','#477480','#386777',deep,deep][u])
    box(x,0,1,14+rnd(2),deep);box(x,0,1,12,leaf);box(x,0,1,7,grass)
  }
  box(187,0,35,35,'#266292')
  for(let x=189;x<221;x++){
    box(x,0,1,34,[teal,teal,'#2fadd8','#45d4df'][rnd(4)])
    box(x,5+rnd(9),1,16+rnd(13),['#42bce4','#7de9eb','#b5ffed','#abfbec','#e2ffe7'][rnd(5)])
    if(!rnd(2))box(x,1+rnd(12),1,4+rnd(7),foam)
  }
  for(let i=0;i<4;i++){const x=190+i*9;box(x,11,7,1,foam);box(x+1,12,3,1,'#8af4ef')}
  oval(204,37,27,6,'#36b8c9');oval(204,36,24,5,'#7de5dd')
  for(let i=0;i<30;i++){let x=183+rnd(43),y=30+rnd(9);oval(x,y,3+rnd(4),1+rnd(3),i%3?foam:'#aeffea');dot(x,y-5,cream)}
  for(let i=0;i<13;i++)box(182+rnd(42),41+rnd(5),2+rnd(6),1,foam)
  function stone(x,y){
    oval(x,y+1,8,3,sea);oval(x,y,8,2,'#86eee5');oval(x,y-1,7,2,foam);oval(x,y-3,6,4,ink)
    oval(x,y-4,5,3,rock);oval(x-1,y-5,4,2,'#82a1a5');box(x-3,y-7,4,1,'#d0d9ae');box(x-4,y-6,1,2,'#bdced0');box(x+3,y,6,1,foam)
  }
  stone(233,63);stone(187,130);stone(225,145)
  box(168,88,72,26,'#196b91');box(166,88,74,21,'#153951')
  box(163,85,77,21,'#833d39')
  for(let x=164;x<240;x+=7){
    box(x,86,6,19,['#de8452','#ec9d56','#ec9755'][rnd(3)]);box(x,86,1,19,'#ffc470')
    box(x+1,89,5,2,'#cd6948');box(x+4,91+rnd(5),1,5,'#c96b44');box(x+2,94+rnd(2),1,4,'#ffc571')
    dot(x+3,91,wood);dot(x+3,101,wood);dot(x+3,102,cream)
  }
  for(const y of [83,102]){
    box(163,y,77,6,ink);box(163,y+1,77,4,wood);box(163,y+1,77,2,'#e58f50');box(163,y+1,77,1,'#ffd074')
    for(let x=161;x<240;x+=20){
      bevel(x,y-3,8,12,1,ink);box(x+1,y-2,6,10,wood);box(x+2,y-1,2,8,'#db8043')
      bevel(x,y-5,8,6,2,ink);bevel(x+1,y-4,6,4,1,'#ffce78');box(x+2,y-3,3,1,'#cc7742')
    }
  }
  function fence(x,y,n){
    box(x,y+3,12*n,3,shadow);box(x,y-6,12*n,7,wood);box(x,y-5,12*n,4,'#df8d52');box(x,y-5,12*n,1,'#ffdc8e')
    for(let i=0;i<=n;i++){let a=x+i*12;bevel(a,y-11,7,16,2,wood);box(a+1,y-9,5,12,'#e49350');box(a+1,y-9,2,11,'#ffcc76');box(a+2,y-10,3,2,light);dot(a+4,y-4,wood)}
  }
  function flowers(x,y,n){
    for(let i=0;i<n;i++){
      let a=x+i%4*6+rnd(2),b=y+Math.floor(i/4)*6+rnd(3)
      sprite(a,b,{a:cream,b:rnd(3)?'#ff7760':'#eeffff',c:'#f9cf53',v:'#e35054',s:'#2e9457',g:'#65ba46'},['..a..','.bbb.','abcba','.vb.s','sgss.','..s..'])
    }
  }
  function bush(x,y){
    oval(x,y,9,3,shadow);oval(x,y-3,10,5,deep)
    for(let i=0;i<8;i++){let a=x+rnd(13)-6,b=y-3-rnd(5);oval(a,b,3,2,'#189460');oval(a,b-1,3,2,leaf);box(a-2,b-3,3,1,lime)}
  }
  function tree(x,y,alt=0){
    const p=alt?['#194e4d','#237457','#40a549','#84c641','#b3dc4a','#edf578']:['#144651','#176862','#198957','#36b357','#71d24e','#c5ed65']
    oval(x,y-1,15,4,shadow)
    bevel(x-6,y-15,13,16,2,deep);box(x-4,y-11,9,11,'#794142');box(x-3,y-9,3,8,'#bc7043');box(x,y-6,2,4,'#955440')
    const clumps=[[0,-29,10],[-8,-23,10],[7,-24,10],[-12,-16,7],[12,-16,7],[0,-15,11],[-7,-12,7],[7,-12,7]]
    for(const [a,b,r] of clumps)oval(x+a,y+b,r,r-1,p[0])
    for(const [a,b,r] of clumps)oval(x+a,y+b-1,r-1,r-3,p[1])
    for(let j=0;j<4;j++){
      const n=5-j
      for(let i=0;i<n;i++){
        let a=x+(i-(n-1)*.5)*7+rnd(3)-1,b=y-14-j*6+rnd(3)-(j===0?Math.abs(i-2)*2:0)
        if(j===3){a=x-4+i*7;b=y-30-rnd(3)}
        oval(a,b,5,4,p[1]);oval(a,b-1,5,4,p[2]);oval(a-1,b-2,4,3,p[3])
        for(let m=0;m<8;m++){
          let u=a-4+rnd(7),v=b-4+rnd(4)
          let c=m<3&&j>0?p[4]:p[2+rnd(2)]
          box(u,v,2,1,c);dot(u+1,v+1,c)
        }
        if(j>0||i===0){box(a-3,b-5,4,1,p[4]);box(a-4,b-4,3,1,p[4]);box(a-3,b-5,2,1,p[5])}
      }
    }
    for(let j=0;j<3;j++){let a=x-7+j*6,b=y-27-rnd(5);sprite(a,b,{a:p[5],b:p[4],d:p[2]},['..aa.','aab..','.b.bd','..d..'])}
  }
  for(let x=-6;x<175;x+=30)tree(x,12+rnd(6),rnd(2))
  tree(237,12);tree(166,23);tree(133,26,1);tree(5,42,1)
  fence(96,45,3);flowers(103,49,8)
  tree(148,46);bush(154,52);tree(1,67);bush(19,76)
  const post='#824044',brass='#fee38b',wall='#ffecb4'
  oval(62,74,41,6,shadow)
  box(24,33,77,41,ink);box(26,34,73,38,wall);box(26,67,73,5,'#d59153')
  box(26,65,73,2,post);box(26,48,73,5,'#edb973')
  for(let x=26;x<97;x+=8){box(x,68,1,4,post);box(x,68,7,1,'#ffd387')}
  for(let x of [26,46,75,95]){box(x,47,4,25,post);box(x+1,50,1,20,'#de8554')}
  for(let x of [32,80]){
    box(x,53,12,12,post);box(x+1,54,10,10,'#346788');box(x+1,57,10,7,'#54bcbc');box(x+1,60,10,4,'#8be2cb')
    box(x+2,55,2,2,cream);box(x+5,54,2,10,brass);box(x+1,58,10,1,brass)
    box(x-2,64,16,3,wood);box(x-1,64,14,1,'#fbc063')
  }
  bevel(53,51,19,23,4,post);bevel(55,52,15,21,3,ink);bevel(56,54,13,18,3,'#156478')
  box(57,57,11,14,'#238686');box(59,56,7,6,'#8be5c7');box(62,56,1,6,post);box(59,59,7,1,post)
  box(65,65,2,2,'#ffb248');dot(65,65,cream)
  for(let y=73;y<=76;y+=3){box(51,y,23,4,wood);box(52,y,21,2,'#eb9858');box(52,y,21,1,brass)}
  box(23,44,79,5,post);box(24,45,77,1,'#de7354')
  for(let i=0;i<28;i++){
    const start=17+Math.floor((27-i)*.53),end=125-start,y=17+i
    box(start,y,end-start+1,1,ink)
    for(let x=start+2;x<end-1;x++){
      let phase=(x+Math.floor(i/6)*5)%10,t=i%6
      dot(x,y,i===0?ink:i===1?'#ffa658':t===5||t===4&&phase===0?'#983447':t===0?'#dc4747':phase===1&&t<4||t===1&&phase>1&&phase<6?'#ff9562':phase===0||phase===9||t===4?'#d44248':'#f56547')
    }
    if(i>1){box(start+1,y,2,1,'#ffb76a');box(end-2,y,2,1,'#a13948')}
  }
  box(31,16,64,2,ink);box(32,17,62,2,brass);box(19,42,88,2,'#ab3744');box(20,42,86,1,'#ffa454')
  box(81,10,11,17,ink);box(82,11,9,14,post)
  for(let k=0;k<4;k++){box(82,11+3*k,8,2,'#b55747');box(83+(k%2)*4,11+k*3,2,2,'#ef8757')}
  bevel(79,7,15,7,1,ink);box(80,8,13,4,'#dd7546');box(80,8,13,2,cream)
  oval(62,32,10,10,'#a43844');oval(62,30,9,9,post);oval(62,30,8,8,'#f4a65f')
  oval(62,30,7,7,wall);oval(62,30,5,5,'#306188');box(58,31,9,2,'#4ec2bb')
  box(62,24,1,13,brass);box(56,30,13,1,brass);dot(60,28,cream)
  bush(25,74);bush(98,73);flowers(28,72,4);flowers(73,72,4);flowers(109,61,4)
  fence(-9,95,4);flowers(3,82,8);tree(1,102,1)
  oval(144,83,6,2,shadow);box(141,70,6,14,deep);box(142,70,4,13,wood);box(143,71,2,11,'#de834a')
  bevel(133,65,22,12,2,ink);bevel(134,66,20,10,1,'#bd643a');box(135,67,18,7,'#ffbf67')
  box(135,67,18,1,'#ffe496');box(139,70,10,2,wood);line(146,68,149,71,wood);line(146,73,149,70,wood)
  flowers(129,109,8);fence(110,133,3);flowers(42,111,8);bush(138,135)
  tree(-1,135);tree(32,142,1);tree(62,155);tree(17,165);tree(134,163,1);tree(158,174)
  bush(74,160);bush(115,159);flowers(90,123,4)
  return canvas
}

function traveler(x=116,y=97,alone=false){
  const {canvas,blit,oval,sprite}=drawing(240,160)
  if(!alone)blit(village(),0,0)
  if(!alone)oval(x,y+1,10,2,'#c58e61')
  sprite(x-11,y-22,{
    k:'#242638',h:'#703b3b',r:'#e34636',o:'#ff7b32',a:'#ffb947',s:'#ffe47a',w:'#fff8da',n:'#fe995a',
    f:'#ffdc99',t:'#cc6b4a',b:'#2969a5',l:'#5fc9cb',c:'#ff6342',d:'#34375d',m:'#b74637'
  },[
  '........kkkkkk.........',
  '......kkaassaokk.......',
  '.....kaassaaaaoork.....',
  '....kassaaaaaoooork....',
  '....kaaooooooooorrk....',
  '....kaoooooooorrrmk....',
  '...kkrrrrrrrrrrmmhkk...',
  '..krohmmmmmmmmmmhhork..',
  '.kaaaaaaaooooooooorrmk.',
  'kssssssaaaaaaaoooooormk',
  '.kkrrrmmmmmmmmmmmmmmkk.',
  '...khhhhtffffffthhhk...',
  '...khftfkfffffkftfhk...',
  '...khfffdfffffdfffhk...',
  '....khntfffffffntkk....',
  '....kkhwtttttttwhkk....',
  '...kchbrcwwwwwcrbhck...',
  '...kbbllbrcccrblbbbk...',
  '...kffbblbbcbblbbffk...',
  '...kftkdbbbbbbddktfk...',
  '....kkkhdkkkkkdhkkk....',
  '.....khhhhk.khhhhk.....',
  '.....kwwhhk.kwwhhk.....',
  '.....kkkkkk.kkkkkk.....'])
  return canvas
}

function gba(){
  const unit=drawing(230,164)
  unit.blit(handheld(),0,0)
  unit.blit(traveler(),67,43,96,64)
  return unit.canvas
}

function beacon(){
  const {canvas,rnd,rect,oval,dot,line,gleam}=drawing(160,144,531)
  const a='#1c2429',b='#535d64',c='#a2aaab',d='#eef0e7'
  rect(0,0,160,144,b)
  for(let i=0;i<97;i++)dot(rnd(160),rnd(82),rnd(5)?c:d)
  oval(52,42,26,26,d)
  for(let i=0;i<9;i++){const x=rnd(154),y=45+rnd(39);rect(x,y,16+rnd(34),1,c);rect(x-6,y+2,12+rnd(12),1,c)}
  for(let i=0;i<100;i++){let x=rnd(160),y=120-rnd(34);rect(x,y,4+rnd(8),1,c)}
  for(const [x,y] of [[15,27],[63,56],[82,18],[98,65],[125,32],[11,70],[150,12]])gleam(x,y,1,d)
  rect(0,84,160,60,a)
  for(let i=0;i<480;i++){let x=rnd(160),y=85+rnd(59);rect(x,y,1+rnd(9),1,(Math.abs(x-49)<rnd(21)+1)?(rnd(3)?d:c):rnd(4)?b:c)}
  for(let x=0;x<160;x++){
    const y=Math.floor(112+Math.sin(x/17)*6+Math.sin(x/6)*2-x*.15+rnd(3))
    if(x>86){rect(x,y,1,60,a);rect(x,y,1,2,c);rect(x,y+2,1,1+rnd(9),b)}
  }
  for(let y=0;y<48;y++){
    let s=Math.floor(y/8);rect(107-s,47+y,14+s*2,1,a)
    rect(108-s,47+y,9+s,1,(y%20<10)?d:b)
    rect(117,47+y,3+s,1,(y%20<10)?c:a)
  }
  for(let y of [52,73])rect(111,y,2,4,a)
  rect(104,43,20,5,a);rect(105,43,18,1,d);rect(107,34,14,9,a);rect(109,35,10,7,d)
  for(let x of [110,117])rect(x,35,1,7,c)
  rect(114,20,1,11,a)
  for(let y=0;y<9;y++)rect(114-y,25+y,2*y+1,1,a)
  for(let y=0;y<8;y++)line(113,38,0,39+y*2,c)
  gleam(113,38,3,d)
  for(let x=0;x<160;x++)rect(x,130+Math.sin(x/9)*3+Math.sin(x/4)+rnd(3)-x*.11,1,40,a)
  for(let i=0;i<37;i++){let x=87+rnd(78),y=119+rnd(19);rect(x,y,1,rnd(7),b)}
  return canvas
}

function highPass(){
  const {canvas,blit,rect,line,oval,dot,rnd}=drawing(160,144)
  rect(0,0,160,144,'#2f2f76')
  for(let j=0;j<24;j++)dot(rnd(160),rnd(23),'#e0b8e5')
  blit(vista(),0,18,160,107);rect(0,125,160,19,'#181933')
  for(let x=0;x<160;x++)rect(x,131+Math.sin(x*.08)*7+rnd(3),1,25,'#101528')
  for(let i=0;i<7;i++){rect(1+i*6,62-Math.floor(i*.6),4,1,'#ecd5b1');dot(i*6,63-Math.floor(i*.6),'#f9dfbb')}
  oval(61,54,14,5,'#322249');oval(63,53,12,4,'#e2464b')
  rect(42,50,13,4,'#752944');rect(43,49,12,2,'#ff7551');rect(42,45,5,7,'#ff7743')
  rect(58,49,7,3,'#214f7d');rect(59,48,5,2,'#b3ecf6')
  rect(71,50,3,7,'#ffe09c');rect(77,45,1,16,'#fff6cd');line(74,53,78,53,'#391738')
  for(let j=0;j<10;j++)rect(59-j,53+j,9,1,j===9?'#9b374c':'#ff944c')
  rect(51,59,9,1,'#fff6db')
  return canvas
}

function upright(c,screen){
  const {canvas,blit,rnd,rect,bevel,oval,line,dot,gleam}=drawing(230,164,c?442:6712)
  const i='#0c1020',face=c?'#48d0bf':'#e3ded9',middle=c?'#219998':'#a6a2b5',edge=c?'#aaffdc':'#fff6e7',dark=c?'#176071':'#6e687e'
  for(let j=0;j<134;j++)dot(34+rnd(162),14+rnd(128),['#353655','#514a79','#2e3a51'][rnd(3)])
  for(let [x,y] of [[64,42],[170,63],[187,95],[60,107],[166,21],[51,80],[49,55],[176,122]])gleam(x,y,rnd(3)+1,['#fbd280','#bcb3ff','#72fcda','#fff9d9'][rnd(4)])
  oval(115,151,43,3,'#182035');oval(115,151,31,2,'#242f48')
  for(const [x,y,w,h,cut,col] of [[72,8,86,136,9,i],[74,10,82,132,7,dark],[74,10,82,128,7,middle],[75,10,80,126,6,edge],[77,12,76,121,5,face]]){
    for(let r=0;r<h;r++){
      let a=r<cut?cut-r:Math.max(0,r-h+cut+1)
      let b=r<cut?cut-r:Math.max(0,r-h+cut+1+(c?0:9))
      rect(x+a,y+r,w-a-b,1,col)
    }
  }
  if(!c){rect(75,19,80,1,middle);rect(75,20,80,1,edge);rect(81,11,1,8,middle);rect(147,11,1,8,middle)}
  const y=c?18:24
  bevel(80,y,70,63,4,middle);bevel(80,y-1,70,62,4,'#292637')
  bevel(82,y,66,59,3,c?'#1b2633':'#5b566d')
  bevel(87,y+3,56,49,1,i)
  blit(screen,89,y+5,52,45)
  rect(86,y+4,1,47,middle);oval(84,y+21,1,1,'#ff5e6b')
  for(let j=0;j<6;j++)rect(104+4*j,y+55,3,1,c?['#9bffda','#fe6874','#aa9aff','#70d7ff','#ffba69','#eeff8d'][j]:'#ccc5d8')
  const b=c?97:103
  function pad(x,y,cl){rect(x+7,y,8,22,cl);rect(x,y+7,22,8,cl)}
  pad(83,b-8,middle);pad(83,b-10,i);pad(84,b-11,'#333547')
  rect(92,b-11,6,1,'#808497');rect(84,b-4,7,1,'#79758b');oval(94,b,3,3,'#262439')
  for(let [x,y] of [[127,b+4],[141,b-3]]){
    oval(x,y,7,7,middle);oval(x,y-1,6,6,i);oval(x,y-2,5,5,c?'#3b4352':'#ab2856')
    oval(x-1,y-4,4,3,c?'#525a72':'#f44e74');rect(x-3,y-6,4,1,edge)
  }
  for(let x of [103,116]){
    bevel(x,120,10,5,2,dark);bevel(x,119,10,4,1,'#3d4253');rect(x+1,119,8,1,'#797c8d')
  }
  for(let j=0;j<5;j++){let x=131+j*3;line(x,123-j,x+2,129-j,dark);line(x+1,123-j,x+3,129-j,edge)}
  return canvas
}

function cart(sys='GBA'){
  const {canvas,rect,bevel,oval,line,gleam}=drawing(144,96)
  const col=sys==='GB'?'#ccc6c4':sys==='GBC'?'#64d7bb':'#aba5ff'
  for(let [x,y] of [[12,46],[23,24],[112,12],[128,68],[19,75]])gleam(x,y,2,col)
  oval(72,88,32,2,'#242a3d')
  bevel(32,13,80,68,4,'#070b13');bevel(33,13,78,66,4,'#555773');bevel(33,11,78,64,4,col)
  bevel(34,12,76,62,4,'#43425b');bevel(35,11,74,62,3,'#575a76');bevel(34,10,76,62,3,'#686d85')
  bevel(32,10,80,12,2,'#343646');bevel(32,9,80,11,2,'#747891')
  rect(35,9,74,1,col);bevel(47,11,50,7,2,'#565771')
  for(let j=0;j<3;j++)for(let x of [35,101])rect(x,12+j*2,8,1,'#b1b0c6')
  bevel(41,25,62,40,2,'#444457');bevel(42,26,60,38,2,'#26263c');bevel(43,27,58,36,2,col)
  for(let j=0;j<28;j+=5)line(45+j,28,44,29+j,'#7c78b8')
  oval(72,45,15,15,'#232d43')
  for(let j=-8;j<=8;j++)rect(72-(8-Math.abs(j)),45+j,(8-Math.abs(j))*2+1,1,col)
  gleam(72,45,2,'#fffce0')
  return canvas
}

function logo(palette = defaultPalette){
  const letters={
    T:['11111111','11111111','00011000','00011000','00011000','00011000','00011000','00011000','00011000'],
    a:['0000000','0000000','0111110','0000011','0111111','1100011','1100011','1100111','0111011'],
    m:['0000000000','0000000000','1111101110','1111111111','1100110011','1100110011','1100110011','1100110011','1100110011'],
    e:['0000000','0000000','0111110','1100011','1111111','1111111','1100000','1100011','0111110'],
    s:['0000000','0000000','0111111','1100000','1111110','0111111','0000011','0000011','1111110']
  }
  const {canvas,dot}=drawing(42,11,undefined,palette.base)
  const first = [palette.brandT,palette.shade,palette.deep]
  const rest = [palette.brandRest,palette.muted,palette.deep]
  for(let d=2;d>=0;d--){
    let x=0
    for(const l of 'Tames'){
      const rows=letters[l],color=l==='T'?first:rest
      rows.forEach((r,j)=>[...r].forEach((v,i)=>{
        if(v==='1')dot(x+i,j+d,color[d])
      }))
      x+=rows[0].length+(l==='T'?0:1)
    }
  }
  return canvas
}

// Seven-pixel type shared by the tagline and the large Home controls.
const glyphs={
  G:[15,16,16,23,17,17,15], T:[31,4,4,4,4,4,4],
  a:[0,0,14,1,15,17,15],e:[0,0,14,17,31,16,15],
  f:[3,4,15,4,4,4,4],i:[1,0,1,1,1,1,1],l:[2,2,2,2,2,2,3],
  m:[0,0,26,21,21,21,21],n:[0,0,30,17,17,17,17],
  o:[0,0,14,17,17,17,14],r:[0,0,11,12,8,8,8],
  s:[0,0,15,16,14,1,30],u:[0,0,17,17,17,17,15],
  y:[0,0,17,17,17,17,15,1,14],
  S:[15,16,16,14,1,1,30], Q:[14,17,17,17,21,18,13],
  E:[31,16,16,30,16,16,31], M:[17,27,21,21,17,17,17],
  O:[14,17,17,17,17,17,14], R:[30,17,17,30,20,18,17],
  b:[16,16,30,17,17,17,30],c:[0,0,15,16,16,16,15],
  g:[0,0,15,17,17,17,15,1,14],h:[16,16,30,17,17,17,17],
  p:[0,0,30,17,17,17,30,16,16],t:[4,4,15,4,4,4,3],
  v:[0,0,17,17,17,10,4], w:[0,0,17,17,21,21,10],
  '▸':[0,8,12,14,12,8,0], '·':[0,0,0,1,0,0,0],
  '↑':[4,14,21,4,4,4,4], '↓':[4,4,4,4,21,14,4], '/':[1,1,2,4,8,16,16]
}

function lettering(text, draw) {
  let x = 0
  for (const ch of text) {
    if (ch === ' ') { x += 4; continue }
    const rows = menuGlyphs[ch]
    if (!rows) return Infinity
    const width = Math.max(...rows).toString(2).length
    if (draw) rows.forEach((bits, y) => {
      for (let j = 0; j < width; j++)
        if (bits & (1 << (width - 1 - j))) draw(x + j, y)
    })
    x += width + 1
  }
  return x
}

// Use whole device pixels per stroke. Leave the terminal row intact if the
// text is unknown or the measured cells cannot fit a larger face.
export function homeLine(runs, {width, height, blocks, gap = 4}, centered, palette = defaultPalette) {
  const parts = runs.map(({text, tone}) => ({text:text.trim(), tone})).filter(r => r.text)
  const active = parts[0]?.tone === 'pill'
  const pillRun = active ? runs.find(r => r.tone === 'pill') : null
  const nudged = Boolean(pillRun && /^ {2,}▸/.test(pillRun.text) && parts[0].text.startsWith('▸'))
  const label = nudged ? parts[0].text.slice(1).trimStart() : ''
  const span = parts.reduce((sum, part, i) => sum + lettering(i === 0 && nudged ? '▸ ' + label : part.text) + gap, -gap)
  // One source pixel maps directly to one half block.
  const scale = blocks ? 1 : Math.floor(Math.min(height / (centered ? 18 : 13), width / (centered ? Math.max(225, span) : 104)))
  if (!parts.length || !Number.isFinite(span) || !centered && span > 90) return
  if (blocks && (width < (centered ? span : 104) || height < (centered ? 10 : 13))) return
  if (!blocks && scale < 2) return
  const {canvas, rect} = drawing(width, height, undefined, palette.base)
  const start = Math.floor((width - 104 * scale) / 2)
  if (active) rect(start, Math.floor((height - 13 * scale) / 2), 104 * scale, 13 * scale, palette.pillBg)
  let x = centered ? Math.floor((width - span * scale) / 2) : start + (active ? 5 : 14) * scale
  const top = Math.floor((height - 8 * scale) / 2)
  for (const [i, part] of parts.entries()) {
    const ink = active ? palette.pillInk : palette[part.tone] ?? palette.title
    if (i === 0 && nudged) {
      const caretX = start + 8 * scale
      lettering('▸', (dx, dy) => rect(caretX + dx * scale, top + dy * scale, scale, scale, ink))
      const labelX = start + 14 * scale
      const advance = lettering(label, (dx, dy) => rect(labelX + dx * scale, top + dy * scale, scale, scale, ink))
      x = labelX + (advance + gap) * scale
      continue
    }
    const advance = lettering(part.text, (dx, dy) => rect(x + dx * scale, top + dy * scale, scale, scale, ink))
    x += (advance + gap) * scale
  }
  return {...canvas, id:JSON.stringify(nudged ? ['home', palette.base, centered, 'nudge', parts] : ['home', palette.base, centered, parts])}
}

function subtitleArt(palette = defaultPalette, cursorHidden = false){
  const temp = drawing(140,10,undefined,palette.base)
  let x=0, inTerminal=false
  for(const ch of 'Games for your Terminal'){
    if(ch===' '){x+=4;continue}
    if(ch==='T') inTerminal=true
    const color = inTerminal ? palette.tagGold : palette.tagMain
    for(const shift of [1,0]) lettering(ch,(dx,dy)=>{
      temp.rect(x+dx,dy+shift,1,1,shift ? palette.deep : color)
    })
    x+=lettering(ch)
  }
  if (!cursorHidden) temp.rect(x+1,6,5,1,palette.detail)
  const out = drawing(x+6,10,undefined,palette.base)
  out.blit(temp.canvas,0,0,x+6,10)
  return out.canvas
}

// Single pixel-grid brand lockup: Tames wordmark (3x) aligned cleanly above
// the pixel-lettered "Games for your Terminal" tagline (1x) so both edges lock.
function brandLockup(wordmark, tag, base = defaultPalette.base) {
  const width = Math.max(wordmark.width * 3, tag.width)
  const height = wordmark.height * 3 + 7 + tag.height
  const lockup = drawing(width, height, undefined, base)
  lockup.blit(wordmark, 0, 0, wordmark.width * 3, wordmark.height * 3)
  lockup.blit(tag, 0, wordmark.height * 3 + 7, tag.width, tag.height)
  return lockup.canvas
}

// Fetching the banner or the three visible cards never draws the rest of
// the catalog. Keep a stable bitmap identity when a card comes back.
const painters = {
  logo:() => logo(), tagline:() => subtitleArt(),
  banner:() => brandLockup(homeArt.logo, homeArt.tagline),
  bannerNoCursor:() => brandLockup(homeArt.logo, subtitleArt(undefined, true)),
  gba, gbc:() => upright(true,highPass()), gb:() => upright(false,beacon()),
  cartGBA:() => cart('GBA'), cartGBC:() => cart('GBC'), cartGB:() => cart('GB'),
  traveler() {
    const hero = drawing(23,24)
    hero.blit(traveler(11,22,true),0,0)
    return hero.canvas
  }
}

export const homeArt = {
  get handheld() { return this.gba },
  get cartridge() { return this.cartGBA }
}
for (const [id,paint] of Object.entries({...painters,...consoleDrawings})) {
  let image
  Object.defineProperty(homeArt,id,{enumerable:true, get() {
    return image ??= Object.assign(consoleDrawings[id] ? paint(drawing) : paint(), {id})
  }})
}
Object.freeze(homeArt)

// Only built-in artwork has a replaceable canvas. Game and save frames
// never enter this cache, even when a pixel exactly matches the old base.
const themed = new WeakMap()
let smallGba, smallNes
export function menuArt(key, palette = defaultPalette, transparent = false, blockConsole = false) {
  const original = blockConsole && key === 'gba' ? smallGba ??= {...gbaBlocks(),id:'blocks-gba'}
    : blockConsole && key === 'nes' ? smallNes ??= {...nesBlocks(),id:'blocks-nes'}
    : homeArt[key]
  if (!original || !palette?.shade) return original
  const cached = themed.get(original)
  const base = transparent ? 'transparent' : palette.base
  if (cached?.base === base) return cached
  const background = transparent ? 0 : pixel(base)
  const canvas = key === 'logo' ? logo(palette)
    : key === 'banner' || key === 'bannerNoCursor'
    ? brandLockup(logo(palette),subtitleArt(palette,key === 'bannerNoCursor'),palette.base)
    : {...original, pixels:original.pixels.map(ink => ink === BG ? background : ink)}
  const image = {...canvas, id:original.id + base, base}
  themed.set(original,image)
  return image
}

// Extra characters used outside the wordmark. Menus use fixed advances so
// the input caret, meter and right-aligned actions keep their cell positions.
const menuGlyphs = {
  ...glyphs,
  A:[14,17,17,31,17,17,17], B:[30,17,17,30,17,17,30], C:[15,16,16,16,16,16,15],
  D:[30,17,17,17,17,17,30], F:[31,16,16,30,16,16,16], H:[17,17,17,31,17,17,17],
  I:[7,2,2,2,2,2,7], J:[7,2,2,2,2,18,12], K:[17,18,20,24,20,18,17],
  L:[16,16,16,16,16,16,31], N:[17,25,25,21,19,19,17], P:[30,17,17,30,16,16,16],
  U:[17,17,17,17,17,17,14], V:[17,17,17,17,17,10,4], W:[17,17,17,21,21,21,10],
  X:[17,17,10,4,10,17,17], Y:[17,17,10,4,4,4,4], Z:[31,1,2,4,8,16,31],
  d:[1,1,15,17,17,17,15], j:[1,0,1,1,1,1,1,1,6], k:[8,8,9,10,12,10,9],
  q:[0,0,15,17,17,17,15,1,1], x:[0,0,17,10,4,10,17], z:[0,0,31,2,4,8,31],
  0:[14,17,19,21,25,17,14], 1:[2,6,2,2,2,2,7], 2:[14,17,1,2,4,8,31],
  3:[30,1,1,14,1,1,30], 4:[2,6,10,18,31,2,2], 5:[31,16,16,30,1,1,30],
  6:[14,16,16,30,17,17,14], 7:[31,1,2,4,8,8,8], 8:[14,17,17,14,17,17,14],
  9:[14,17,17,15,1,1,14],
  ' ':[], '.':[0,0,0,0,0,0,1], ',':[0,0,0,0,0,0,1,1,2], ':':[0,0,1,0,0,1],
  ';':[0,0,1,0,0,1,1,2], '!':[1,1,1,1,1,0,1], '?':[14,17,1,2,4,0,4],
  '-':[0,0,0,31], '_':[0,0,0,0,0,0,31], '+':[0,4,4,31,4,4], '=':[0,0,31,0,31],
  '%':[25,25,2,4,8,19,19], '&':[12,18,20,8,21,18,13], '#':[10,10,31,10,31,10,10],
  '(': [1,2,4,4,4,2,1], ')':[4,2,1,1,1,2,4], '[':[7,4,4,4,4,4,7], ']':[7,1,1,1,1,1,7],
  "'":[1,1], '"':[5,5], '~':[0,0,0,9,22], '|':[1,1,1,1,1,1,1,1,1], '\\':[16,16,8,4,2,1,1],
  '<':[0,1,2,4,2,1], '>':[0,4,2,1,2,4], '‹':[0,1,2,4,2,1], '›':[0,4,2,1,2,4],
  '←':[0,4,8,31,8,4], '→':[0,4,2,31,2,4], '…':[0,0,0,0,0,0,21],
  'Ⅱ':[27,27,27,27,27,27,27], '×':[0,17,10,4,10,17], '┆':[1,1,0,1,1,0,1,1],
  '█':[31,31,31,31,31,31,31], '░':[21,10,21,10,21,10,21], '━':[0,0,0,31,31,0,0],
  '⌘':[27,27,10,31,10,27,27], '↵':[0,1,5,9,31,8,4], '⌫':[0,15,21,18,21,15]
}

export function menuLine(runs, palette = defaultPalette) {
  const text = runs.map(run => run.text).join('')
  // Keep the original terminal text for names outside our pixel font.
  if (![...text].every(ch => Object.hasOwn(menuGlyphs,ch))) return
  const {canvas,rect} = drawing(text.length * 6,12,undefined,palette.base)
  let x = 0
  for (const {tone,text} of runs) {
    const pill = tone === 'pill' || tone === 'pillAction'
    const input = tone.startsWith('input')
    if (pill || input) rect(x,0,text.length*6,12,pill ? palette.pillBg : palette.inputBg)
    const ink = pill ? (tone === 'pill' ? palette.pillInk : palette.pillSub)
      : tone === 'input' ? palette.inputText : palette[tone] ?? palette.text
    for (const ch of text) {
      const rows = menuGlyphs[ch]
      const offset = Math.floor((5-Math.max(0,...rows).toString(2).length)/2)
      rows.forEach((bits,y) => {
        for (let bit=0;bit<5;bit++) if (bits & (1<<bit)) rect(x+4-offset-bit,y+2,1,1,ink)
      })
      x += 6
    }
  }
  return canvas
}
