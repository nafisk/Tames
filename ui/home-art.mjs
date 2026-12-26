// The original Tames screen study, drawn into native-size pixel buffers.
// Keep the artwork local and independent of game files and emulation.
function drawing(w,h,seed=12028){
  const pixels = new Uint32Array(w*h).fill(0xff0e171e)
  const canvas = {width:w,height:h,pixels}
  function rect(x,y,a,b,color) {
    const left = Math.round(x), top = Math.round(y)
    const end = Math.min(w,left+Math.round(a))
    if (end<=0 || left>=end || a<=0 || b<=0) return
    const ink = 0xff000000 | Number.parseInt(color.slice(1),16)
    for (let row=Math.max(0,top);row<Math.min(h,top+Math.round(b));++row)
      pixels.fill(ink,row*w+Math.max(0,left),row*w+end)
  }
  function blit(image,x,y,width=image.width,height=image.height) {
    for(let j=0;j<height && y+j<h;j++) for(let i=0;i<width && x+i<w;i++){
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
function handheld(){
  const {canvas,rect,dot,rnd,oval,line,bevel,sprite,gleam}=drawing(230,164)
  const ink='#080c1b',md='#34345e',shadow='#28284d',face='#9c97fa',edge='#eae2ff',white='#fff6e4',aqua='#78f3c3'
  // Orbital trails and starbursts behind the floating handheld.
  for(let i=0;i<195;i++){
    let x=rnd(224)+3,y=rnd(149)+6
    if(Math.abs((x-115)/112)**2+Math.abs((y-80)/79)**2<.99)
      dot(x,y,['#363656','#242746','#584776','#293453','#6661a2'][rnd(5)])
  }
  for(const [x,y,n,c] of [[12,65,2,'#646aa4'],[216,112,2,aqua],[37,34,3,aqua],[190,22,2,'#afa3ff'],[68,143,2,'#c8baff'],[158,142,1,'#fff1b2'],[114,17,2,'#f4cd7b'],[29,117,2,'#ffce80'],[213,47,3,'#ffe692'],[18,91,1,white],[178,137,2,'#817eca'],[85,26,1,'#c7beff'],[16,48,1,'#766dd4'],[193,120,1,'#eee9fc'],[56,25,1,'#fff5db']])gleam(x,y,n,c)
  function meteor(x,y,c){for(let i=0;i<8;i++)rect(x+2*i,y-i,2,1,i<2?c:i<5?'#56598f':'#303654');dot(x-1,y+1,c)}
  meteor(50,22,edge);meteor(173,32,'#b9a9ff');meteor(93,147,'#99eada')
  oval(116,138,58,3,'#141d30');oval(116,138,44,2,'#1b253e')
  // The silhouette has chamfered shoulders, a broad screen and curved grips.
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
  // Display glass.
  bevel(58,38,114,84,7,'#c3b6ff');bevel(58,37,114,84,7,'#403b71')
  bevel(59,37,112,83,6,'#1d213d');bevel(60,38,110,81,6,'#2c3053')
  bevel(64,41,102,70,2,'#45456d');bevel(64,40,102,70,2,'#101629')
  for(let i=0;i<3;i++){let c=[aqua,edge,'#a99dea'][i];line(109+4*i,116,111+4*i,113,c);line(110+4*i,116,112+4*i,113,c)}
  // Directional pad and tactile buttons.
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
const consoleArt=handheld()

function riverbend(){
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
  // A gently curving road with scattered ochre stones.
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
  // Rock shelf, waterfall and foamy splashes.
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
  // Wooden footbridge, railing shadows and end grain.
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
  // The riverside inn. Tiled eaves, glazed panes, a round gable window.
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
  // Wooden road sign.
  oval(144,83,6,2,shadow);box(141,70,6,14,deep);box(142,70,4,13,wood);box(143,71,2,11,'#de834a')
  bevel(133,65,22,12,2,ink);bevel(134,66,20,10,1,'#bd643a');box(135,67,18,7,'#ffbf67')
  box(135,67,18,1,'#ffe496');box(139,70,10,2,wood);line(146,68,149,71,wood);line(146,73,149,70,wood)
  flowers(129,109,8);fence(110,133,3);flowers(42,111,8);bush(138,135)
  tree(-1,135);tree(32,142,1);tree(62,155);tree(17,165);tree(134,163,1);tree(158,174)
  bush(74,160);bush(115,159);flowers(90,123,4)
  return canvas
}
const ground=riverbend()
function traveler(x=116,y=97,alone=false){
  const {canvas,blit,oval,sprite}=drawing(240,160)
  if(!alone)blit(ground,0,0)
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
const field=traveler()
const hero=drawing(23,24)
hero.blit(traveler(11,22,true),0,0)
const unit=drawing(230,164)
unit.blit(consoleArt,0,0)
unit.blit(field,67,43,96,64)

function logo(){
  const letters={
    T:['11111111','11111111','00011000','00011000','00011000','00011000','00011000','00011000','00011000'],
    a:['0000000','0000000','0111110','0000011','0111111','1100011','1100011','1100111','0111011'],
    m:['0000000000','0000000000','1111101110','1111111111','1100110011','1100110011','1100110011','1100110011','1100110011'],
    e:['0000000','0000000','0111110','1100011','1111111','1111111','1100000','1100011','0111110'],
    s:['0000000','0000000','0111111','1100000','1111110','0111111','0000011','0000011','1111110']
  }
  const {canvas,dot}=drawing(42,11)
  for(let d=2;d>=0;d--){
    let x=0
    for(const l of 'Tames'){
      const rows=letters[l],color=l==='T'?['#ffc269','#e4743e','#7e3732']:['#fff1cd','#c8b59b','#544c49']
      rows.forEach((r,j)=>[...r].forEach((v,i)=>{
        if(v==='1')dot(x+i,j+d,color[d])
      }))
      x+=rows[0].length+(l==='T'?0:1)
    }
  }
  return canvas
}
const wordmark=logo()
export const homeArt = {logo:wordmark,handheld:unit.canvas,traveler:hero.canvas}
