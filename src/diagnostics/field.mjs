// An original, 120 x 80 tile-art study. Each pair of rows becomes one terminal row.
export function field() {
  const W=120, H=80, rows=Array.from({length:H},()=>Array(W).fill('#8ada71'))
  let seed=877
  const rand=n=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)>>>8)%n
  const dot=(x,y,c)=>{ if(y>=0&&y<H&&x>=0&&x<W) rows[y][x]=c }
  function box(x,y,w,h,c){for(let j=y;j<y+h;j++)for(let i=x;i<x+w;i++)dot(i,j,c)}
  function oval(x,y,w,h,c){
    for(let d=-h;d<=h;d++){let r=Math.round(w*Math.sqrt(1-(d/(h+.35))**2));box(x-r,y+d,r*2+1,1,c)}
  }
  function stamp(x,y,pal,pic) {
    pic.forEach((r,j)=>[...r].forEach((k,i)=>{if(pal[k])dot(x+i,y+j,pal[k])}))
  }
  const ink='#24334e',grass='#8ada71',shade='#37ac75',sun='#c8ed77',clover='#58c471',dark='#236160',
    sand='#f9d38a',sand2='#ffe3a1',path='#ffe6ad',wood='#945454',wooh='#ffd38c',woom='#d98859',
    sea='#32c8c2',surf='#d8ffdb',aqua='#83eee1',reef='#1787a3',blue='#229dbc'
  for(let y=0;y<H;y++) for(let x=0;x<W;x++){
    if(Math.sin((x+y*0.3)*.18)+Math.sin(y*.45-x*.07)>.92)dot(x,y,'#9cde6c')
    if(rand(24)===1) dot(x,y,rand(2)?clover:sun)
  }
  for(let i=0;i<146;i++){
    const x=rand(92),y=rand(80)
    stamp(x,y,{l:sun,m:clover,s:shade},rand(2)?['l.l','.m.']:['.l.','m.s','.m.'])
  }
  // A fork in the ochre road leading from the cottage down to the footbridge.
  for(let y=0;y<H;y++)for(let x=0;x<89;x++){
    let d=Math.min(
      y>29 && y<51 ? Math.abs(x-(31+Math.max(0,y-40)*.25))-5 : 100,
      x>27? Math.abs(y-(47+2*Math.sin((x-37)*.08)))-5 : 100,
      y>48 ? Math.abs(x-(59-Math.min(12,(y-48)*.69)))-6 : 100
    )
    if(d<=1.3+rand(2)*.4){dot(x,y,d>1.15?clover:d>.5?'#ceb474':d>0?sand:rand(28)?path:sand)}
  }
  for(let i=0;i<60;i++){
    let x=rand(84),y=30+rand(50)
    if(rows[y][x]===path){box(x,y,rand(2)+1,1,'#f0bd7e');dot(x,y+1,'#fff5cb')}
  }
  // Stone bank and river. The hand-stepped shoreline leaves the distance legible.
  let bank=[]
  for(let y=0;y<H;y++){
    let b=y<18?86:y<24?85:y<28?82:y<33?80:y<40?82:y<44?84:y<52?83:y<56?81:y<61?78:y<67?77:y<72?79:81
    bank.push(b)
    for(let x=b;x<W;x++){
      let d=x-b
      let c=d===0?dark:d===1?'#9a7557':d===2?'#efb469':d===3?'#926144':d===4?reef:d===5?surf:d===6?aqua:d<10?sea:
        Math.sin(y*.15+x*.21)+Math.cos(y*.34-x*.04)>.18?blue:'#25b8c4'
      dot(x,y,c)
    }
    if(y%5===1)box(b+1,y,2,1,'#ffd585')
  }
  for(let i=0;i<128;i++){
    let y=rand(80),x=bank[y]+7+rand(37)
    const color=[reef,sea,sea,'#49ddd0',aqua][rand(5)]
    box(x,y,2+rand(4),1,color)
    if(rand(4)===1)box(x+4,y-1,2,1,color)
  }
  // Waterfall over a dark basalt ledge.
  for(let x=83;x<W;x++){
    let y=12+Math.round(Math.sin(x*.5)*1.5)
    box(x,0,1,y+5,reef);box(x,0,1,y+3,ink)
    box(x,0,1,y+1,[dark,'#387378','#568c83','#568c83','#387378'][x%5])
    box(x,0,1,7+Math.round(Math.cos(x*.32)),dark)
    box(x,0,1,5,shade);box(x,0,1,3,grass)
  }
  box(93,0,18,17,'#1e6994');box(94,0,16,18,'#5de6dd')
  for(let i=0;i<15;i++){
    const x=94+i
    box(x,0,1,5+rand(4),rand(2)?blue:sea)
    box(x,4+rand(3),1,11+rand(3),['#349fc0','#6cdfe5','#a3f7e5',surf,'#6cdfe5'][i%5])
    if(i%4===2)box(x,5,1,4+rand(4),surf)
  }
  oval(102,19,13,3,sea);oval(102,18,11,3,aqua)
  for(let i=0;i<14;i++)oval(93+rand(18),16+rand(4),2+rand(2),1+rand(2),rand(2)?surf:'#b5ffef')
  for(const [x,y] of [[93,24],[99,27],[110,23],[112,36],[92,38],[106,56],[99,63],[88,72],[108,75]]){
    box(x,y,4,1,aqua);box(x-2,y-1,2,1,surf);dot(x+4,y-1,surf)
  }
  function rock(x,y) {
    oval(x,y+1,5,2,reef);oval(x,y,5,1,aqua);oval(x,y-1,4,2,ink)
    oval(x,y-2,3,2,'#3c7180');oval(x-1,y-3,2,1,'#7ea6a2');box(x-2,y-4,2,1,'#c9d4b6')
    box(x-3,y+1,4,1,surf)
  }
  rock(114,29);rock(90,65);rock(108,70)
  // Footbridge, cast shadow, timber joints and post caps.
  box(84,45,37,11,reef);box(83,39,37,14,'#623e4d')
  box(83,41,37,10,'#a35346')
  for(let x=83;x<120;x+=4){
    box(x,41,3,9,rand(2)?'#e98d51':'#eb9d57')
    box(x,41,1,9,'#ffd580');box(x+1,43+rand(3),1,3,'#cb6f48')
    dot(x+1,42,wood);dot(x+1,49,wood)
  }
  for(const y of [38,50]){
    box(81,y,39,3,ink);box(81,y,39,1,'#ffc26a');box(81,y+1,39,1,wood)
    for(let x=81;x<W;x+=11){
      box(x,y-2,5,7,ink);box(x+1,y-2,3,6,wood);box(x+1,y-1,1,4,woom)
      box(x+1,y-3,3,1,ink);box(x+1,y-2,3,2,wooh);dot(x+2,y-1,woom)
    }
  }
  function fence(x,y,n) {
    box(x,y+1,n*6,2,shade);box(x,y-3,n*6,4,wood);box(x,y-3,n*6,2,wooh)
    for(let i=0;i<=n;i++) {
      let u=x+i*6
      box(u,y-4,4,7,wood);box(u+1,y-5,2,1,wood)
      box(u+1,y-4,2,6,woom);box(u+1,y-4,1,5,wooh);dot(u+2,y-3,wooh)
      dot(u+2,y-1,wood)
    }
  }
  function flowers(x,y,n){
    for(let i=0;i<n;i++){
      let u=x+i%4*4+(i%3),v=y+Math.floor(i/4)*4+(i%2)
      stamp(u,v,{p:rand(3)?'#ff7466':'#fffbe6',o:'#ffdb56',a:'#ffffc0',d:dark,g:shade},['.a.','pop','gpd','.d.'])
    }
  }
  // Layered round tree crowns with a scalloped edge and small leaf clusters.
  function tree(x,y,light=0) {
    const leaf=light?['#184c54','#227e60','#40a956','#7dcb45','#c7ed61']:['#19475a','#187361','#25a762','#53ca5a','#a6e965']
    oval(x,y-1,8,2,shade)
    box(x-3,y-7,7,8,ink);box(x-2,y-5,5,5,'#8c5042');box(x-1,y-4,1,4,'#bd7343')
    box(x-4,y,9,1,dark);box(x-1,y,2,1,wood)
    const blobs=[[0,-12,9,8],[-6,-9,4,4],[0,-7,6,4],[6,-9,4,4],[-5,-14,4,4],[5,-14,4,4],[0,-17,5,4]]
    for(const [u,v,w,h] of blobs) oval(x+u,y+v,w,h,leaf[0])
    for(const [u,v,w,h] of blobs) oval(x+u,y+v,w-1,h-1,leaf[1])
    for(const [u,v,s] of [[-6,-10,3],[-1,-8,4],[4,-9,3],[6,-12,2],[-5,-14,3],[1,-13,4],[4,-15,3],[0,-17,4]]){
      const a=x+u,b=y+v
      oval(a,b,s,s-1,leaf[2]);oval(a-1,b-1,s-1,s-2,leaf[3])
      if(v<-10||u<0)box(a-2,b-2,s-1,1,leaf[4])
      dot(a+1,b-1,leaf[3]);dot(a-1,b,leaf[2]);dot(a,b+1,leaf[1])
    }
  }
  function shrub(x,y) {
    oval(x,y,5,2,dark);oval(x,y-2,5,3,'#26875b')
    for(const [u,v] of [[-3,-2],[2,-2],[0,-4]]) {
      oval(x+u,y+v,2,2,'#52bf56');box(x+u-1,y+v-1,2,1,sun)
    }
  }
  for(let x=-4;x<98;x+=15)tree(x,8+rand(4),rand(2))
  tree(120,10);tree(81,16);tree(63,17,1);tree(6,21,1)
  fence(46,24,3);flowers(50,27,7);tree(76,29);shrub(79,31)
  tree(1,36);shrub(11,39)
  // White seaside inn, terracotta fish-scale tiles and a little round attic window.
  oval(31,36,22,3,shade)
  const pink='#cf4650',roof='#ef6454',lit='#ff9961',tile='#ac3848',cream='#fff0bd',post='#84474b'
  box(12,18,39,20,ink);box(13,19,37,17,cream);box(13,33,37,3,'#dd9a63')
  for(let x=13;x<50;x+=6)box(x,34,1,2,post)
  for(let x of [13,24,37,48]){box(x,23,2,12,post);box(x,25,1,9,woom)}
  for(let x of [16,40]){
    box(x,26,7,7,post);box(x+1,27,5,5,'#4187ac')
    box(x+1,29,5,3,'#89e6db');dot(x+2,28,'#ffe9a7')
    box(x+3,27,1,5,cream);box(x+1,29,5,1,cream);box(x-1,33,9,1,post)
    box(x,33,7,1,wooh)
  }
  box(27,25,9,12,post);box(28,26,7,11,ink);box(29,28,5,9,'#21858e');box(30,28,3,3,'#92ebcb')
  dot(33,33,'#ffe77e');box(27,37,9,2,wood);box(27,37,9,1,wooh)
  box(12,22,39,3,post);box(14,24,35,1,'#da9164')
  box(10,22,43,2,ink)
  for(let j=0;j<14;j++){
    let inset=Math.floor((13-j)*.55)
    let start=9+inset,end=53-inset,y=9+j
    box(start,y,end-start+1,1,ink)
    for(let x=start+1;x<end;x++){
      let v=(x+(j>>2)*3)%6
      dot(x,y,j===0?ink:j===1?lit:j%4===1?pink:v===0&&j%4!==0?pink:v===1&&j%4===2?lit:j%4===0?tile:roof)
    }
    if(j>0){dot(start+1,y,lit);dot(end-1,y,tile)}
  }
  box(15,8,32,1,ink);box(16,9,30,1,'#ffd083');box(10,22,43,1,tile);box(11,21,41,1,lit)
  box(40,5,6,9,ink);box(41,6,4,7,post);box(41,6,2,6,woom);box(39,4,8,4,ink);box(40,5,6,2,lit);box(40,5,6,1,cream)
  oval(31,16,5,5,tile);oval(31,15,4,4,post);oval(31,15,3,3,cream);oval(31,15,2,2,'#357899')
  box(31,13,1,5,wooh);box(29,15,5,1,wooh)
  shrub(13,37);shrub(49,38);flowers(16,37,4);flowers(36,38,4)
  fence(-5,48,4);flowers(2,42,5);tree(1,52,1)
  // Direction post at the turn, with a chiseled arrow.
  box(71,36,3,6,dark);box(72,37,1,4,woom);box(67,33,11,6,ink);box(68,34,9,4,'#ffc879');box(68,37,9,1,woom)
  box(70,35,5,1,wood);dot(73,34,wood);dot(73,36,wood)
  flowers(63,55,8);fence(56,65,3);flowers(20,57,7);shrub(70,66)
  tree(0,71);tree(16,72,1);tree(31,79);tree(8,85);tree(66,85,1);tree(82,88)
  shrub(37,80);shrub(58,79)
  // Original traveler in a tangerine rain hat, dark hair and a blue windbreaker.
  oval(58,51,6,1,'#d69e63')
  stamp(51,36,{
    k:'#22243e',h:'#733942',r:'#e6433f',a:'#ff8338',s:'#ffe07b',w:'#fff8da',
    f:'#ffd99d',t:'#db8462',b:'#2674af',l:'#60d4d3',c:'#fe554a',d:'#35345e'
  },[
    '.....kkkkk.....',
    '...kkasssak....',
    '..kassaaarrk...',
    '..ksaaaaaarrk..',
    '..kaaaaaaarhk..',
    '.khrrrrrrrhhhk.',
    'kassssssaaaarrk',
    '.kkkkkkkkkkkkk.',
    '..khfkfffkfhk..',
    '..ktfkfffkftk..',
    '...khftttfhk...',
    '..kkrcwwwbrkk..',
    '..kblbrcbblbk..',
    '..kffbblbbffk..',
    '...kkdkkkdkk...',
    '...khhk.khhk...',
    '...kkk...kkk...'
  ])
  return rows
}
