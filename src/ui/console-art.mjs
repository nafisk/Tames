// Original hardware silhouettes. The caller supplies the shared pixel drawing tools.
export const consoleDrawings = Object.freeze({
  snes, nes, genesis, mastersystem, gamegear, nds, ps1,
  psp, n64, dreamcast, gamecube, ps2, n3ds, wii
})

function snes(drawing){
  const {canvas,rect,bevel,oval}=drawing(120,88)
  const ink='#090d1b',deep='#515064',shade='#88879f',mid='#b3b1c5',shell='#d9d7df',lit='#fffaf2'
  oval(60,80,48,3,ink)
  bevel(6,39,108,42,7,ink);bevel(8,40,104,39,6,deep);bevel(8,39,104,37,5,shade)
  bevel(9,41,102,33,5,mid);rect(13,72,94,2,'#a49fb4')
  for(let y=0;y<54;y++){
    const x=6+Math.max(0,9-Math.floor(y/5))+Math.max(0,3-y)
    rect(x,4+y,120-2*x,1,ink);rect(x+2,4+y,116-2*x,1,shade)
    rect(x+2,4+y,113-2*x,1,lit);if(y>1&&y<53)rect(x+4,4+y,110-2*x,1,shell)
  }
  for(let y=7;y<13;y+=2){rect(21,y,78,1,shade);rect(21,y+1,78,1,lit)}
  for(let y=16;y<36;y+=3)for(const x of [16,99]){
    rect(x,y,5,1,mid);rect(x,y+1,5,1,lit)
  }
  bevel(21,15,78,24,4,shade);bevel(21,13,78,23,4,mid)
  bevel(22,12,76,22,4,lit);bevel(23,13,74,20,3,shell)
  bevel(26,18,68,13,4,lit);bevel(26,17,68,13,4,shade);bevel(28,18,64,11,3,deep)
  bevel(30,19,60,9,2,ink);rect(34,21,52,6,'#393844');rect(35,22,50,1,'#706e7f')
  rect(31,31,58,1,mid)
  bevel(43,35,34,24,2,deep);rect(45,36,30,19,shade);rect(46,37,28,15,mid)
  for(let y=40;y<51;y+=3){rect(49,y,22,1,shade);rect(49,y+1,22,1,shell)}
  for(const x of [23,79]){
    bevel(x-1,37,20,20,2,lit);bevel(x-1,36,20,20,2,shade);rect(x+1,38,16,17,deep)
    const y=x===23?38:42
    bevel(x,y,18,12,2,'#443775');bevel(x,y-1,18,10,2,'#7962c7')
    rect(x+1,y,16,2,'#b7a4ff');rect(x+2,y,12,1,'#e1d6ff');rect(x+2,y+7,14,1,'#574399')
    for(let j=0;j<3;j++)rect(x+3,y+3+j,12,1,j===1?'#a28af0':'#6c53b2')
  }
  rect(10,58,100,2,deep);rect(12,60,96,1,shell)
  rect(14,51,5,3,'#853658');rect(15,51,3,2,'#ff545f');rect(15,51,2,1,'#ffb295')
  for(const x of [21,67]){
    bevel(x,63,32,11,4,shell);bevel(x,62,32,11,4,deep);bevel(x+1,63,30,9,3,ink)
    bevel(x+2,64,28,7,3,'#47475c');rect(x+18,64,1,7,ink)
    for(const i of [3,7,11,15,20,23,26])rect(x+i,66,2,3,ink)
    rect(x+4,70,10,1,'#686783')
  }
  return canvas
}

function nes(drawing){
  const {canvas,rect,bevel,oval}=drawing(120,82)
  const ink='#090d19',black='#232433',slate='#444655',dark='#686a79',gray='#91929e',shell='#dad8d4',lit='#fffaf0'
  oval(60,75,49,2,ink)
  bevel(6,32,108,44,3,ink);rect(8,35,104,38,dark);rect(9,54,101,17,gray)
  rect(9,69,101,2,'#7f7e8b');rect(10,55,100,2,'#585969')
  for(let y=0;y<32;y++){
    const x=6+Math.round((30-y)*.32)
    rect(x,4+y,120-2*x,1,ink);rect(x+2,4+y,116-2*x,1,lit)
    if(y>1)rect(x+4,4+y,111-2*x,1,shell)
    rect(115-x,4+y,3,1,'#afafba')
    const a=74+Math.floor(y*.14),w=19+Math.floor(y*.22)
    rect(a,4+y,w,1,black);rect(a+1,4+y,w-2,1,[dark,slate,ink][y%3])
  }
  rect(15,34,58,1,'#c4c2c5');rect(17,8,56,1,'#e7e5de')
  rect(8,36,104,18,'#afafba');rect(8,36,102,16,shell);rect(8,36,102,2,lit)
  rect(8,53,104,3,black);rect(8,53,104,1,slate)
  rect(78,36,25,37,black);rect(78,36,25,2,slate);rect(78,53,25,3,ink)
  bevel(13,35,61,18,1,dark);rect(14,36,59,16,lit);rect(15,37,58,14,'#e8e5df')
  rect(15,49,58,2,'#c0bfc5');bevel(32,47,23,6,2,dark);bevel(33,48,21,5,1,black)
  rect(34,48,19,1,ink);rect(35,52,17,1,slate)
  rect(14,62,5,4,slate);rect(15,63,3,2,'#ff4b57');rect(15,63,2,1,'#ffb094')
  for(const x of [22,38]){
    bevel(x,60,14,9,1,'#b9bac2');bevel(x,59,14,9,1,slate);rect(x+1,60,12,6,dark)
    rect(x+1,60,11,4,shell);rect(x+2,60,10,1,lit);rect(x+2,64,10,1,gray)
  }
  for(const x of [80,92]){
    bevel(x,57,9,15,2,slate);bevel(x,56,9,15,2,ink);rect(x+1,57,6,12,'#333747')
    rect(x+1,57,5,1,dark)
    for(let j=0;j<7;j++){
      const a=x+2+(j%2)*3,b=59+Math.floor(j/2)*3
      rect(a,b,2,2,ink);rect(a,b,1,1,'#c4ab87')
    }
  }
  return canvas
}

function genesis(drawing){
  const {canvas,rect,bevel,oval,line}=drawing(126,82)
  const ink='#060a13',base='#151724',face='#2b2e41',slate='#41485e',rim='#68738a',glint='#9baac0'
  oval(63,75,48,2,ink)
  bevel(6,35,114,40,8,ink);bevel(8,36,110,37,7,slate);bevel(9,37,108,35,6,base)
  bevel(10,40,106,29,5,face);rect(15,66,96,3,'#202232')
  for(let y=0;y<47;y++){
    const x=6+Math.max(0,8-Math.floor(y/5))+Math.max(0,6-y)
    rect(x,4+y,126-2*x,1,ink);rect(x+1,4+y,124-2*x,1,rim)
    if(y>1)rect(x+3,4+y,120-2*x,1,face)
    rect(121-x,4+y,3,1,base)
  }
  for(let j=0;j<12;j++){
    const x=88+Math.floor(j/2)
    rect(x,9+j*3,17,1,rim);rect(x,10+j*3,17,2,base)
  }
  oval(54,30,40,24,ink);oval(54,28,40,23,rim);oval(54,29,39,22,base)
  oval(54,28,36,21,slate);oval(54,28,34,20,ink);oval(54,28,32,18,face)
  oval(54,28,29,16,base);oval(54,29,28,15,'#212434')
  for(let j=0;j<7;j++){
    const y=10+j,x=54-Math.round(36*Math.sqrt(1-((28-y)/21)**2))
    rect(x,y,j<3?4:2,1,j<4?glint:rim);rect(107-x,y+23-2*j,2,1,rim)
  }
  bevel(21,20,66,15,5,slate);bevel(21,19,66,15,5,ink);bevel(23,20,62,12,4,'#393c50')
  bevel(25,22,58,8,2,ink);rect(28,23,52,4,base);rect(28,26,52,1,slate)
  rect(29,30,50,1,rim)
  bevel(8,45,110,14,4,ink);bevel(9,45,108,11,3,slate);bevel(10,46,106,9,2,base)
  rect(12,47,71,6,'#602037');rect(12,47,71,1,'#b2495e');rect(13,51,70,2,'#411929')
  bevel(16,46,20,9,2,ink);bevel(18,46,10,7,1,face);rect(19,46,8,1,glint)
  for(let x=20;x<28;x+=2)rect(x,48,1,3,rim)
  rect(41,48,6,3,'#fc394f');rect(42,48,3,1,'#ffd5aa')
  bevel(86,46,20,10,2,ink);bevel(87,45,18,8,2,'#818a9b');rect(89,45,14,1,'#d5d4d7')
  rect(90,50,12,1,rim);rect(13,57,98,1,slate)
  oval(21,63,5,4,rim);oval(21,63,4,4,base);oval(21,63,2,2,ink)
  for(let i=0;i<5;i++)line(32+i*3,62,32+i*3,66,ink)
  rect(30,63,18,2,slate);rect(34,61,5,6,base);rect(35,61,3,4,glint)
  for(const x of [62,88]){
    bevel(x,60,21,10,3,rim);bevel(x,60,21,9,3,ink);bevel(x+2,61,17,7,2,'#303446')
    for(let j=0;j<9;j++)rect(x+4+(j%5)*3+(j>4?1:0),63+(j>4?2:0),1,1,'#e3c48c')
  }
  return canvas
}

function mastersystem(drawing){
  const {canvas,rect,bevel,oval,line}=drawing(130,72)
  const ink='#070b14',black='#151923',face='#2c3040',slate='#494f61',rim='#778297',red='#e13547'
  oval(65,66,52,2,ink)
  bevel(7,34,116,32,5,ink);bevel(9,35,112,29,4,slate);bevel(10,36,110,27,3,black)
  for(let y=0;y<42;y++){
    const x=6+Math.max(0,10-Math.floor(y/4))
    rect(x,4+y,130-2*x,1,ink);rect(x+1,4+y,128-2*x,1,rim)
    if(y>1)rect(x+3,4+y,124-2*x,1,y<23?face:slate)
    rect(125-x,4+y,3,1,black)
  }
  for(let j=0;j<6;j++){
    const x=20-Math.floor(j*.75)
    rect(x,8+j*3,26,2,ink);rect(x+1,10+j*3,25,1,slate)
  }
  bevel(46,9,64,17,2,ink);bevel(46,7,64,17,2,slate);rect(47,8,62,15,black)
  rect(50,11,56,9,ink);rect(52,12,52,5,face);rect(52,16,52,1,rim);rect(51,20,54,1,slate)
  rect(13,27,104,1,rim);rect(12,28,106,2,ink)
  for(let y=0;y<15;y++){
    const x=12-Math.floor(y/4)
    rect(x,30+y,130-2*x,1,black);rect(x,30+y,28+y,1,y<2?'#ff7663':y>12?'#8a1d39':red)
    rect(x+30+y,30+y,2,1,red)
  }
  for(let x=59;x<92;x+=5)line(x,31,x-2,43,face)
  for(let y=32;y<44;y+=4)rect(55,y,38,1,face)
  for(const x of [95,107]){
    bevel(x,32,10,10,1,rim);bevel(x,32,10,9,1,ink);rect(x+1,33,8,6,slate)
    rect(x+1,33,7,1,'#b5becd');rect(x+2,36,6,1,face)
  }
  rect(8,45,114,2,slate);rect(8,47,114,2,ink);rect(11,49,108,12,face)
  bevel(14,51,14,9,1,ink);rect(15,52,11,5,slate);rect(15,52,11,1,rim)
  rect(31,53,3,3,'#e92b4e');rect(31,53,2,1,'#ffad81')
  rect(39,53,33,5,slate);rect(39,52,33,5,ink);rect(42,55,27,1,'#654045')
  for(const x of [79,99]){
    bevel(x,51,17,10,3,slate);bevel(x,51,17,9,3,ink);bevel(x+1,52,15,6,2,black)
    for(let i=0;i<9;i++)rect(x+2+i%5*3+(i>4?1:0),54+(i>4?2:0),1,1,'#d6b78e')
  }
  return canvas
}

function gamegear(drawing){
  const {canvas,rect,bevel,oval,line}=drawing(134,74)
  const ink='#080b15',black='#161a26',face='#343b50',slate='#505c74',rim='#7988a2',lit='#abbdd0'
  oval(67,68,49,2,ink)
  for(let y=0;y<65;y++){
    const k=Math.max(0,12-Math.min(y,64-y)),x=6+Math.round(4*((y-32)/32)**2+k*k/17)
    rect(x,4+y,134-2*x,1,ink);rect(x+1,4+y,132-2*x,1,y<57?rim:black)
    if(y>1&&y<61)rect(x+3,4+y,128-2*x,1,y>56?slate:face)
    if(y>6&&y<57)rect(126-x,4+y,5,1,'#272d41')
  }
  rect(22,5,90,1,lit);rect(27,7,80,1,black)
  for(const x of [10,120])for(let y=28;y<48;y+=3)rect(x,y,4,1,slate)
  bevel(35,8,64,55,5,slate);bevel(35,7,64,55,5,ink);bevel(36,8,62,53,4,'#222636')
  bevel(41,13,52,43,2,slate);bevel(41,12,52,43,2,ink)
  for(let y=0;y<37;y++){
    const x=64-Math.floor(y*.55)
    rect(44,15+y,46,1,['#335368','#3a6172','#446d7a','#527f86'][Math.floor(y/10)])
    rect(x,15+y,10,1,'#5d929c');rect(x+13,15+y,3,1,'#51818f')
  }
  rect(44,15,46,1,'#284557');rect(45,16,16,1,'#83b6bc')
  rect(37,20,3,3,'#c42347');rect(37,20,2,2,'#ff7671')
  oval(24,34,10,10,slate);oval(24,33,10,10,black);oval(24,33,9,9,ink)
  bevel(21,24,7,18,1,face);bevel(15,29,19,7,1,face);oval(24,32,3,3,black)
  rect(22,24,5,1,rim);rect(16,29,5,1,rim);rect(28,29,5,1,rim);rect(22,39,5,1,black)
  for(const [x,y] of [[106,38],[117,30]]){
    oval(x,y+1,6,6,slate);oval(x,y,6,6,ink);oval(x,y-1,5,5,black)
    oval(x,y-2,4,3,face);rect(x-2,y-5,4,1,lit);rect(x-3,y-4,2,1,rim)
  }
  oval(109,17,5,4,ink);oval(109,16,4,3,'#4977b5');rect(107,14,4,1,'#b5e4fb')
  for(let j=0;j<6;j++){
    const x=102+j*3,y=51-Math.floor(j/2)
    line(x+1,y,x+3,y+7,slate);line(x,y,x+2,y+7,ink)
  }
  return canvas
}

function nds(drawing){
  const {canvas,rect,bevel,oval}=drawing(110,108)
  const ink='#0b101c',deep='#555e75',shade='#949db1',mid='#c2cbd9',shell='#e9eef2',lit='#fffefd'
  oval(55,100,42,2,ink)
  bevel(7,5,96,50,6,ink);bevel(8,5,94,49,5,shade);bevel(9,5,92,47,4,lit)
  bevel(10,7,90,44,3,shell);rect(12,50,86,2,mid)
  bevel(5,54,100,47,5,ink);bevel(6,54,98,46,4,shade);bevel(7,55,96,43,3,mid)
  bevel(6,53,98,43,4,lit);bevel(8,54,94,41,3,shell);rect(11,95,88,1,'#d1dae4')
  for(const y of [12,59]){
    bevel(30,y-2,50,38,2,lit);bevel(30,y-3,50,38,2,shade);bevel(31,y-2,48,36,1,mid)
    rect(33,y,44,32,y===12?deep:'#959eac')
    for(let j=0;j<30;j++){
      const x=37+Math.floor((29-j)*.55)
      rect(34,y+j+1,42,1,(y===12?['#608daa','#689bb6','#76abc3']:['#76a8be','#82b7c8','#90c1ce'])[Math.floor(j/10)])
      rect(x,y+j+1,9,1,'#addaea');rect(x+12,y+j+1,3,1,'#9dcfe0')
    }
    rect(34,y+1,42,1,'#537d9b');rect(35,y+2,12,1,'#def8ff')
  }
  for(const x of [19,91]){
    for(const y of [10,44])bevel(x-3,y,7,3,1,mid)
    for(const [i,j] of [[-2,-3],[2,-3],[-4,0],[0,0],[4,0],[-2,3],[2,3]])rect(x+i-1,27+j,2,2,shade)
  }
  bevel(8,49,94,8,3,shade);bevel(9,49,92,6,2,mid);rect(11,50,88,2,lit)
  for(const x of [24,84]){rect(x,49,2,7,shade);rect(x+2,50,1,5,lit)}
  rect(54,52,2,1,deep);rect(91,50,2,4,'#59da87');rect(95,50,2,4,shade)
  bevel(15,64,8,18,2,shade);bevel(10,69,18,8,2,shade)
  bevel(16,64,6,16,1,lit);bevel(11,69,16,6,1,lit)
  rect(16,65,6,14,mid);rect(12,70,14,5,mid)
  rect(17,66,4,1,shell);rect(12,70,4,1,shell);rect(22,70,4,1,shell)
  for(const [x,y] of [[91,66],[85,72],[97,72],[91,78]]){
    oval(x,y+1,3,3,shade);oval(x,y-1,3,3,mid);rect(x-1,y-3,3,1,lit);rect(x-1,y-2,3,2,shell)
  }
  for(const y of [85,90]){bevel(84,y,6,3,1,shade);rect(85,y,4,2,mid);rect(85,y,4,1,lit)}
  rect(37,97,36,2,shade);rect(38,97,34,1,deep);rect(83,97,5,2,deep);rect(90,97,3,2,ink)
  return canvas
}

function ps1(drawing){
  const {canvas,rect,bevel,oval}=drawing(120,86)
  const ink='#090d1a',deep='#515568',shade='#81879b',mid='#b3b7c4',shell='#cdd0d8',lit='#eef0ee'
  oval(60,78,47,3,ink)
  bevel(7,51,106,28,4,ink);bevel(8,51,104,26,3,deep);bevel(9,52,102,23,2,shade)
  for(let y=0;y<54;y++){
    const x=6+Math.round(8*(53-y)/53)+Math.max(0,3-y)
    rect(x,4+y,120-2*x,1,ink);rect(x+1,4+y,118-2*x,1,shade)
    rect(x+2,4+y,114-2*x,1,lit);if(y>1)rect(x+4,4+y,111-2*x,1,shell)
    if(y>2&&y<52)for(const i of [x+2,112-x]){
      rect(i,4+y,6,1,[deep,shade,lit][y%3]);rect(i+1,4+y,4,1,[deep,mid,shell][y%3])
    }
  }
  rect(15,56,90,2,lit);rect(15,58,90,2,deep);rect(15,60,90,13,mid)
  oval(60,33,30,23,lit);oval(60,32,30,23,deep);oval(60,32,29,22,shade)
  oval(60,30,29,22,lit);oval(60,31,28,21,mid);oval(60,30,27,20,shell)
  for(let j=0;j<12;j++){
    const x=60-Math.round(27*Math.sqrt(1-((j-19)/20)**2))
    rect(x+1,j+11,3,1,'#dee1e7')
  }
  for(const [x,y,r] of [[24,45,8],[96,45,8],[24,31,5]]){
    oval(x,y+1,r,r-2,lit);oval(x,y,r,r-2,deep);oval(x,y-1,r-1,r-3,shade)
    oval(x,y-2,r-1,r-3,lit);oval(x,y-1,r-2,r-4,mid)
    rect(x-r+3,y-r+2,r*2-6,1,'#fffefa')
  }
  rect(20,51,7,3,deep);rect(21,51,5,2,'#50df93');rect(22,51,3,1,'#bbffac')
  for(const x of [25,61]){
    bevel(x,57,34,18,2,deep);rect(x+1,58,32,16,shade)
    rect(x+2,59,30,6,deep);rect(x+3,60,28,4,shell);rect(x+4,60,26,1,lit)
    rect(x+5,63,24,1,mid);rect(x+3,65,28,1,lit)
    bevel(x+3,67,28,7,2,ink);bevel(x+4,68,26,5,1,deep)
    for(let i=0;i<9;i++)rect(x+6+i*2+Math.floor(i/3)*2,69,1,3,ink)
  }
  return canvas
}

function psp(drawing){
  const {canvas,rect,bevel,oval,dot}=drawing(136,62)
  const ink='#060a16',rim='#8392b0',glass='#191e30',light='#cfebff'
  oval(68,55,54,3,'#1a263a');oval(68,55,46,2,ink)
  for(const x of [13,103]){
    bevel(x,3,20,9,3,rim);rect(x+3,3,14,1,light);rect(x+2,5,16,2,'#4a536c')
  }
  for(let i=0;i<52;i++){
    const y=i+5,d=Math.round(Math.max(0,15-Math.min(i,51-i))**2/17)
    rect(6+d,y,124-2*d,1,ink)
    rect(7+d,y,122-2*d,1,i<2?light:i<48?rim:i===49?'#b4cae3':'#515c77')
    if(i>=2&&i<48)rect(8+d,y,120-2*d,1,i<5?'#464f68':i<11?'#30374c':i<43?glass:'#101322')
  }
  bevel(29,6,78,47,3,'#343c54');bevel(30,6,76,46,2,ink)
  rect(32,9,72,40,'#183166')
  for(let x=0;x<72;x++){
    const a=Math.round(13+7*Math.sin(x/15)),b=Math.round(22+6*Math.cos(x/16))
    rect(x+32,9,1,7,'#1c4381');rect(x+32,9+a,1,40-a,'#2565a8')
    rect(x+32,9+a,1,2,'#66bce8');rect(x+32,9+b,1,40-b,'#28458f')
    rect(x+32,9+b,1,5,'#21a7cb');rect(x+32,9+b,1,2,'#8dfbec')
    rect(x+32,43-Math.sin(x/11)*3,1,3,'#385cb2')
  }
  oval(19,24,10,10,'#363e53');oval(19,24,9,9,ink)
  for(const [x,y,w,h] of [[16,15,7,8],[16,26,7,8],[10,21,8,7],[21,21,8,7]]){
    bevel(x,y,w,h,2,'#475169');bevel(x+1,y+1,w-2,h-2,1,'#272d40');rect(x+2,y,w-4,1,rim)
  }
  oval(19,41,6,6,ink);oval(19,40,5,5,rim);oval(19,41,5,5,'#41475e')
  for(let y=39;y<44;y+=2)for(let x=16;x<=22;x+=2)dot(x,y,'#22273b')
  for(const [x,y] of [[116,17],[109,24],[123,24],[116,31]]){
    oval(x,y+1,4,4,ink);oval(x,y,3,3,'#8190ac');oval(x,y+1,3,3,'#394359')
    rect(x-1,y-2,3,1,light);dot(x-2,y-1,rim)
  }
  for(const x of [24,108]){rect(x,12,4,1,ink);rect(x,13,4,1,'#56617b')}
  for(const x of [34,43,50,73,80,89,97]){bevel(x,50,6,3,1,'#41495d');rect(x+1,50,4,1,rim)}
  rect(119,40,4,2,'#6ef5b6');dot(120,40,'#ddffe8')
  return canvas
}

function n64(drawing){
  const {canvas,rect,oval,bevel,line,dot}=drawing(122,78)
  const ink='#090e1a',dark='#202536',body='#373f53',mid='#505a70',lit='#8793ac'
  oval(61,70,52,4,'#192439');oval(61,69,46,3,ink)
  for(const x of [10,90]){bevel(x,58,22,13,4,ink);bevel(x+1,58,20,11,3,'#292e40')}
  bevel(6,35,110,32,7,ink);bevel(7,36,108,29,6,dark);bevel(8,36,106,26,5,body)
  for(let y=10;y<46;y++){
    const x=Math.round(7+(45-y)*.28+Math.max(14-y,0))
    rect(x,y,122-2*x,1,mid);rect(x,y,2,1,lit);rect(120-x,y,2,1,body)
  }
  rect(21,10,80,1,lit)
  oval(61,26,39,22,dark);oval(61,25,38,21,lit);oval(61,26,37,21,mid)
  oval(61,29,37,18,body);oval(61,26,34,15,mid)
  for(let i=0;i<7;i++){
    const x=22-Math.round(i*.7),y=15+i*2
    for(const a of [x,122-x-7]){rect(a,y,7,1,dark);rect(a,y+1,7,1,'#6a7387')}
  }
  bevel(30,13,62,12,4,lit);bevel(30,12,62,12,4,dark);bevel(32,13,58,9,3,ink)
  bevel(34,15,54,6,2,'#697386');rect(35,18,52,1,dark);rect(36,15,50,1,'#a3aec2')
  bevel(43,29,36,12,3,'#778197');bevel(43,28,36,12,3,dark);bevel(44,29,34,10,2,mid)
  rect(47,29,28,1,lit);bevel(56,36,10,3,1,body);rect(58,37,6,1,dark)
  for(const x of [11,89]){
    oval(x+11,43,12,6,body);oval(x+11,41,12,6,'#69748a');oval(x+11,42,11,5,mid)
  }
  bevel(16,35,12,11,3,dark);bevel(17,35,10,7,2,lit);rect(18,37,8,4,body)
  for(let x=19;x<26;x+=2)rect(x,37,1,3,'#67748d')
  oval(100,41,6,4,dark);oval(100,39,5,3,lit);oval(100,40,4,2,'#69738b')
  line(10,47,26,49,dark);line(95,49,111,47,dark);rect(26,49,70,1,dark)
  for(const x of [28,47,74,93]){
    oval(x,56,9,8,dark);oval(x,55,8,7,'#a5b0be');oval(x,56,7,7,'#6b7689')
    oval(x,55,6,5,ink);rect(x-5,52,11,6,ink);rect(x-4,58,9,1,body)
    for(const u of [-3,0,3])dot(x+u,55,'#d6b588')
  }
  bevel(56,58,10,5,2,ink);rect(58,59,6,2,'#fa4052');rect(59,59,3,1,'#ffbea3')
  return canvas
}

function dreamcast(drawing){
  const {canvas,rect,oval,bevel,line}=drawing(104,84)
  const ink='#121728',shade='#798599',rim='#b2bed0',shell='#e6e6e4',white='#fffdf3'
  oval(52,76,46,3,'#1b273d')
  for(const x of [12,76])bevel(x,71,16,6,2,ink)
  bevel(5,41,94,34,6,ink);bevel(6,42,92,31,5,shade);bevel(7,42,90,29,4,rim)
  bevel(8,49,88,21,4,'#d7dbe0');rect(12,69,80,1,white)
  for(let y=4;y<53;y++){
    const x=6+Math.round((52-y)*.17)+Math.max(0,7-y)
    rect(x,y,104-2*x,1,y===4?white:y<8?rim:shell)
    rect(x,y,2,1,white);rect(102-x,y,2,1,rim)
  }
  for(const x of [20,84])line(x,8,x+(x<52?-5:5),36,rim)
  oval(52,30,36,22,white);oval(52,29,36,22,shade)
  oval(52,28,35,21,rim);oval(52,26,34,20,white);oval(52,27,33,19,'#efeee9')
  oval(52,27,19,12,white);oval(52,26,19,12,'#c4c9d1');oval(52,27,18,11,'#e1e1e0')
  for(const x of [17,87]){
    oval(x,43,8,6,white);oval(x,42,8,6,shade);oval(x,42,7,5,rim)
    oval(x,40,7,4,white);oval(x,41,6,3,'#dbdee0');rect(x-3,38,6,1,white)
  }
  for(let j=0;j<5;j++)rect(47+j,47+j,11-2*j,1,j===0?'#ffc464':'#fc7629')
  rect(7,52,90,2,white);rect(8,54,88,1,rim)
  bevel(10,55,84,13,4,white);bevel(10,54,84,13,4,shade);bevel(11,55,82,11,3,'#a3adbb')
  for(const x of [15,35,55,75]){
    bevel(x,56,14,10,2,'#dae0e7');bevel(x,56,14,9,2,ink)
    rect(x+2,57,10,5,'#374155');rect(x+3,58,8,2,'#647088')
    for(let i=0;i<5;i++)rect(x+3+2*i,61,1,2,'#edce8b')
  }
  return canvas
}

function gamecube(drawing){
  const {canvas,rect,oval,bevel,dot}=drawing(94,94)
  const ink='#100f29',base='#39347f',indigo='#6055b7',lit='#a69bf6',silver='#d3d6e0'
  oval(47,86,41,3,'#1b2740')
  bevel(18,5,58,21,8,'#474454');bevel(19,5,56,18,7,'#9c9ba7')
  bevel(21,6,52,16,6,'#d3cfd2');bevel(23,8,48,16,6,'#686679')
  bevel(25,10,44,14,5,'#0e171e')
  for(const x of [10,70])rect(x,82,14,5,ink)
  bevel(5,39,84,46,4,ink);bevel(6,39,82,44,3,base)
  bevel(7,39,80,42,2,indigo);rect(7,44,2,35,'#8579dd');rect(85,44,2,35,'#4b4097')
  for(let y=14;y<=44;y++){
    const x=6+Math.round((44-y)*.22)
    rect(x,y,94-2*x,1,y===14?lit:'#776bce');rect(x,y,2,1,lit);rect(92-x,y,2,1,indigo)
  }
  oval(47,30,28,14,lit);oval(47,29,28,14,base);oval(47,28,27,13,lit)
  oval(47,29,26,12,'#857add');oval(47,29,21,10,'#b5a6f6')
  oval(47,28,21,10,ink);oval(47,27,19,8,'#21203b');oval(47,26,15,6,'#2b2b49')
  for(const [x,y,r,c] of [[21,21,6,silver],[16,32,4,lit],[76,34,7,lit]]){
    oval(x,y+1,r,r-2,base);oval(x,y-1,r-1,r-2,c);rect(x-2,y-r+1,4,1,'#eee9ff')
  }
  rect(8,44,78,1,lit);bevel(42,42,10,4,1,base);rect(44,43,6,2,'#ff8f27');rect(45,43,4,1,'#ffec8e')
  bevel(10,47,74,22,3,base);bevel(10,47,74,20,3,'#989bb0')
  bevel(11,47,72,18,2,silver);rect(13,47,68,1,'#fff9ee')
  for(let i=0;i<4;i++){
    const x=20+i*18
    for(let j=0;j<=i;j++)dot(x-i+2*j,49,'#63657a')
    oval(x,57,7,7,'#fafaff');oval(x,56,7,6,'#83889e');oval(x,57,6,6,ink)
    oval(x,57,4,4,'#40445a');oval(x,57,3,3,'#25293b')
    for(const j of [-2,0,2]){dot(x+j,56,'#8c91a2');dot(x+j,58,'#8c91a2')}
  }
  for(const x of [12,49]){
    bevel(x,70,33,9,1,'#887ddd');bevel(x,69,33,9,1,ink);rect(x+1,71,31,6,'#4c459f')
    rect(x+2,72,29,1,'#756dcc');bevel(x+10,70,13,3,1,base)
  }
  return canvas
}

function ps2(drawing){
  const {canvas,rect,oval,bevel,line}=drawing(128,70)
  const ink='#070b14',black='#141927',edge='#68748d',mid='#393f53',lit='#909eb8'
  oval(65,63,56,3,'#1b273c');rect(19,61,95,3,ink)
  rect(13,44,108,18,ink);rect(14,46,106,15,black)
  for(let y=47;y<61;y+=3){
    rect(14,y,106,1,mid);rect(14,y,2,1,edge);rect(15,y+1,104,1,ink)
  }
  rect(14,60,106,1,'#4b566e')
  for(const x of [21,31]){
    rect(x,48,9,7,ink);rect(x+1,49,7,5,'#9aa3b5');rect(x+1,50,7,3,black)
    rect(x+2,52,5,1,'#566287')
  }
  rect(43,49,6,5,edge);rect(44,50,4,3,ink)
  rect(6,29,116,17,ink);rect(7,29,114,15,'#232938')
  for(let y=4;y<30;y++){
    const x=6+Math.round((30-y)*.54)
    rect(x,y,128-2*x,1,y===4?edge:y<10?'#434b60':y<23?'#394054':'#30374b')
    rect(x+11,y,1,1,'#525c73');rect(116-x,y,1,1,'#262c40')
    rect(x,y,2,1,edge);rect(126-x,y,2,1,black)
    for(let i=3;i<=9;i+=3){rect(x+i,y,1,1,'#242b3b');rect(127-x-i,y,1,1,'#202635')}
  }
  line(21,4,7,29,lit);rect(6,30,116,1,edge);rect(7,31,114,1,ink)
  for(const x of [11,34]){
    bevel(x,32,21,5,1,ink);rect(x+1,33,19,3,mid);rect(x+2,33,17,1,edge)
    bevel(x,37,21,7,2,'#49546b');bevel(x,37,21,6,2,ink);rect(x+2,38,17,3,'#292e42')
    for(let j=0;j<9;j++)rect(x+2+2*j,40,1,1,'#9c8d78')
  }
  rect(58,32,52,12,ink);rect(59,33,50,10,'#2c3346');rect(60,33,48,1,'#4c556a')
  rect(60,42,48,1,black);rect(59,35,1,6,mid)
  for(const [y,c] of [[32,'#84ff9b'],[38,'#48bfff']]){
    bevel(112,y,8,6,1,ink);rect(113,y+1,6,4,mid);rect(114,y+1,4,1,edge)
    rect(115,y+2,3,2,c)
  }
  return canvas
}

function n3ds(drawing){
  const {canvas,rect,oval,bevel,dot}=drawing(100,100)
  const ink='#081527',dark='#0a475e',teal='#168da0',aqua='#48d4cf',lit='#a4f9e8'
  oval(50,92,43,3,'#192840')
  bevel(8,5,84,48,5,dark);bevel(9,5,82,46,4,aqua);bevel(10,6,80,44,4,ink)
  bevel(11,7,78,42,3,'#182638');bevel(12,8,76,39,2,'#0c1627')
  oval(50,10,2,2,'#384455');oval(50,10,1,1,ink);dot(49,9,'#96d5fc')
  for(const x of [14,81])for(let j=0;j<4;j++)for(let i=0;i<2;i++){
    rect(x+3*i,24+3*j,2,2,'#334459');rect(x+3*i,24+3*j,2,1,'#020712')
  }
  rect(87,14,2,13,teal);rect(87,18,2,5,lit);rect(83,19,2,1,'#8dff95')
  bevel(5,49,90,44,5,ink);bevel(6,49,88,43,4,dark);bevel(6,49,88,40,4,teal)
  bevel(7,49,86,38,3,lit);bevel(8,49,84,37,2,aqua);rect(8,54,84,7,'#2fb9bf')
  bevel(7,46,86,8,3,dark);bevel(8,46,84,6,2,teal);rect(10,47,80,2,aqua)
  for(const x of [10,79]){rect(x,47,11,4,aqua);rect(x,47,11,1,lit);rect(x+5,51,6,1,teal)}
  for(const [x,y,w,h] of [[22,14,56,30],[29,56,42,25]]){
    bevel(x-2,y-2,w+4,h+4,2,y===14?'#293649':teal);rect(x-1,y-1,w+2,h+2,ink)
    for(let i=0;i<w;i++){
      const t=Math.round((i/w)*h),p=Math.round((i/w-.5)**2*h*2)
      rect(x+i,y,1,h,'#643ca0');rect(x+i,y+p,1,h-p,'#ad4baf')
      rect(x+i,y+h-t,1,t,'#fa7891');rect(x+i,y+h-t,1,Math.min(t,2),'#ffddac')
      rect(x+i,y+h-1-p,1,1+p,'#ffac76')
    }
  }
  oval(18,62,8,8,teal);oval(18,62,7,7,dark);oval(18,61,6,6,'#97acbc')
  oval(18,60,6,5,'#f7fff6');oval(18,61,5,4,'#c6d7dc')
  for(const [y,c] of [[78,lit],[77,ink],[76,dark]]){
    rect(16,y-6,5,13,c);rect(12,y-2,13,5,c)
  }
  rect(16,70,5,1,lit);rect(12,74,4,1,lit);rect(21,74,4,1,lit)
  for(const [x,y] of [[82,59],[76,65],[88,65],[82,71]]){
    oval(x,y+1,3,3,lit);oval(x,y,3,3,dark);oval(x,y-1,2,2,teal);rect(x-1,y-3,3,1,lit)
  }
  for(const x of [31,44,57]){rect(x,83,12,3,teal);rect(x,83,12,1,lit)}
  bevel(79,79,8,5,2,teal);rect(81,79,4,1,lit);rect(76,89,4,2,'#48bcff');rect(82,89,3,2,'#ffbb5e')
  return canvas
}

function wii(drawing){
  const {canvas,rect,bevel,line,oval,dot}=drawing(94,100)
  const ink='#1b2940',shadow='#60728a',gray='#98adc0',silver='#c3d2dc',white='#fffef5'
  oval(47,91,42,3,'#1b2a40');oval(36,88,32,6,shadow);oval(36,87,32,5,'#8ca2b9')
  oval(36,86,28,4,'#28384d');bevel(6,77,59,14,3,shadow);bevel(7,76,57,13,2,gray)
  rect(9,79,26,10,silver);rect(9,79,26,1,white);rect(9,88,26,1,gray)
  for(let i=0;i<34;i++){
    const y=5+Math.round(i*.14)
    rect(30+i,y,1,75-Math.round(i*.25),i<2?'#dde7ea':i<25?silver:'#b4c4d1')
    rect(30+i,y,1,1,white);rect(30+i,79-Math.round(i*.11),1,3,gray)
    if(i>22&&i%2===0)rect(30+i,y+3,1,6,gray)
  }
  line(60,10,60,75,gray);line(61,11,61,74,silver)
  line(32,8,60,12,'#ecf5f7');line(32,9,60,13,'#aabecd')
  rect(10,5,20,75,'#ebf2f2');rect(10,5,1,74,white);rect(11,5,19,1,white)
  rect(29,6,1,73,gray);rect(11,78,18,2,silver)
  bevel(21,10,7,61,3,'#93edff');bevel(22,10,5,61,2,'#18a8fa')
  rect(23,12,3,57,ink);rect(26,13,1,55,'#58fcff');rect(24,12,1,56,'#215587')
  for(const y of [10,20,68]){
    bevel(13,y,6,5,1,gray);bevel(14,y,4,4,1,white);rect(14,y+1,4,2,silver)
  }
  rect(14,11,4,2,'#62da68');rect(13,35,6,27,silver);rect(14,36,4,25,'#edf3f4')
  rect(15,36,2,1,gray)
  oval(79,92,10,2,'#213048')
  bevel(70,29,19,63,3,shadow);bevel(71,28,17,63,2,silver);bevel(72,29,15,60,2,white)
  rect(73,28,13,1,ink);oval(74,33,1,1,'#e48787')
  rect(77,34,5,11,gray);rect(74,37,11,5,gray)
  rect(78,35,3,9,'#e5eef2');rect(75,38,9,3,'#e5eef2')
  for(const [y,r] of [[51,4],[75,3],[82,3]]){
    oval(79,y,r,r,gray);oval(79,y-1,r-1,r-1,'#e2eaf0');rect(78,y-r,3,1,white)
  }
  for(const x of [74,79,84]){oval(x,60,2,2,silver);oval(x,59,1,1,x===79?'#6bc5ee':white)}
  for(let y=64;y<71;y+=2)for(let x=76;x<=82;x+=2)dot(x,y,shadow)
  for(let x=74;x<=83;x+=3)rect(x,87,2,1,x===74?'#129eff':gray)
  return canvas
}
