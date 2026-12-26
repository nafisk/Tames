export function battle() {
  const rows = Array.from({length:80}, () => Array(120).fill('#8ae3e6'))
  function dot(x,y,c) {
    if (x>=0 && x<120 && y>=0 && y<80) rows[y][x] = '#'+c
  }
  function bar(x,y,n,c) {
    for (let i=0; i<n; ++i) dot(x+i,y,c)
  }
  function line(c,x,y,X,Y) {
    const n=Math.max(Math.abs(X-x),Math.abs(Y-y),1)
    for(let i=0;i<=n;i++) dot(Math.round(x+(X-x)*i/n),Math.round(y+(Y-y)*i/n),c)
  }
  // Integer silhouettes with a single pixel of ink.
  function poly(c,b,...p) {
    for(let y=Math.min(...p.filter((_,i)=>i%2)); y<=Math.max(...p.filter((_,i)=>i%2)); ++y) {
      const xs=[]
      for(let i=0,j=p.length-2; i<p.length; j=i,i+=2) {
        if((p[i+1]>y)!=(p[j+1]>y)) xs.push(p[i]+(p[j]-p[i])*(y-p[i+1])/(p[j+1]-p[i+1]))
      }
      xs.sort((a,b)=>a-b)
      for(let i=0;i<xs.length;i+=2) bar(Math.ceil(xs[i]),y,Math.floor(xs[i+1])-Math.ceil(xs[i])+1,c)
    }
    for(let i=0, j=p.length-2;i<p.length;j=i,i+=2) line(b||c,p[i],p[i+1],p[j],p[j+1])
  }
  function oval(x,y,w,h,c) {
    for(let i=-h;i<=h;i++){
      const k=Math.floor((w+.32)*Math.sqrt(1-(i/(h+.28))**2))
      bar(x-k,y+i,k*2+1,c)
    }
  }
  const ink='30284a', white='fffbe0'
  // Sunlit cloud banks and layered headlands.
  for(let [y,h,c] of [[0,6,'79d5e2'],[12,5,'9cebea'],[17,6,'baf4e7'],[23,19,'80ded4'],[27,4,'61cfca'],[31,11,'54c5c1'],[42,40,'bbe998']])
    for(let i=y;i<y+h;++i) bar(0,i,120,c)
  for(let [x,y,w,h] of [[2,2,10,2],[12,1,6,2],[21,2,7,1],[50,14,8,2],[57,12,5,4],[65,13,6,3],[70,15,7,1],[106,6,10,2],[113,4,5,4],[120,4,4,4]]) oval(x,y,w,h,'ebffea')
  bar(40,3,12,'d2fbeb'); bar(47,2,10,'d2fbeb')
  poly('79cdbe',null,-1,22,3,19,11,21,20,20,26,23,42,23,51,20,55,20,62,16,68,17,77,22,120,20,120,25,-1,25)
  poly('4cb3ad',null,-1,21,5,22,8,21,16,24,30,24,33,23,38,24,44,24,47,22,50,22,54,21,60,24,67,25,69,26,0,26)
  poly('49aaa0',null,98,26,107,22,114,22,120,15,120,27,98,27)
  for (let [x,y,w,c] of [[0,27,20,'aeefda'],[22,27,8,'aeefda'],[39,27,16,'aeefda'],[54,28,6,white],[63,26,10,'aeefda'],[35,30,5,white],[2,31,6,'adf4d6'],[14,29,11,'adf4d6'],[47,32,8,'8ae7d4'],[59,34,4,white],[51,37,10,'9ff0d3'],[46,38,5,'9ff0d3'],[1,36,8,white],[4,38,17,'88e7cf']]) bar(x,y,w,c)
  for(let [x,y] of [[31,28],[52,31],[8,32],[57,36],[67,8],[102,11]]){
    bar(x-1,y,3,white);dot(x,y-1,white);dot(x,y+1,white)
  }
  for(let x=0;x<120;x++) {
    const y=38+Math.round(3*Math.sin((x-20)/34)+Math.sin(x/8))
    line('ffefbc',x,y,x,y+6);dot(x,y-1,'e3f9d2')
    line('a4df83',x,y+5,x,61)
    line('8cd77f',x,y+11,x,61)
    line('74c786',x,y+17,x,61)
  }
  for(let i=0;i<31;i++) bar(i*37%120,46+(i*11%16),2+i%5,['b8e98b','97dc7a','6bc289'][i%3])
  function island(x,y,w,h) {
    oval(x,y+2,w,h,'328d76'); oval(x,y+1,w,h,'48b673')
    oval(x,y,w,h,'91d96d'); oval(x,y-1,w-1,h-1,'d9ec79')
    oval(x,y,w-4,h-2,'bbe967'); oval(x,y+1,w-9,h-3,'a0d85d')
    for(const [dx,dy] of [[-w+4,0],[-w+9,-2],[-w+13,2],[w-8,2],[w-6,-2],[w-2,1],[7,4],[-6,5]]) {
      const a=x+dx,b=y+dy
      line('56ae60',a-2,b-1,a-1,b)
      line('56ae60',a+1,b-2,a,b)
      bar(a+1,b+1,2,'f9f1a2')
    }
    oval(x,y,w-14,3,'79bd61'); oval(x,y,w-18,2,'539e64')
  }
  island(89,33,30,6)
  island(27,61,36,8)
  // Budclaw. Splayed legs and two open pincers.
  const orange='ff903d', red='df4c39', deep='a43847', yellow='ffdc60', peach='ffbe52'
  for(const [x,d] of [[82,-1],[86,-1],[94,1],[90,1]]) {
    poly(red,ink,x,28,x+3*d,28,x+6*d,31,x+6*d,33,x+3*d,33,x+d,31,x,31)
    bar(x+4*d,31,1,peach)
  }
  for (const [x,d] of [[79,-1],[97,1]]) {
    const a=x+5*d
    poly(red,ink,x,25,x+5*d,23,x+6*d,27,x+2*d,29,x,29)
    poly(orange,ink,a-4,21,a-2,18,a-1,18,a,21,a+2,19,a+3,19,a+4,22,a+3,25,a+1,27,a-2,26,a-4,24)
    poly(red,null,a-3,24,a,25,a+3,23,a+2,25,a+1,26,a-2,25)
    bar(a-3,22,2,yellow); dot(a-2,21,white); dot(a+2,21,yellow)
  }
  oval(88,24,11,8,ink);oval(88,24,10,7,red);oval(87,23,9,6,orange)
  oval(86,27,7,4,peach);oval(86,27,6,3,'ffeda2')
  bar(83,31,8,deep)
  for(const x of [82,90]) {
    oval(x,24,1,2,ink);dot(x,23,white);dot(x,25,'583059')
  }
  bar(79,26,3,'fa6650');bar(91,26,3,'fa6650')
  dot(84,27,ink);bar(85,28,2,ink);dot(87,27,ink)
  bar(94,22,2,yellow);dot(95,24,yellow)
  // Broad leaves and a five-petalled hibiscus.
  for(const [x,d] of [[86,-1],[92,1]]) {
    poly('48b965',ink,x,17,x+4*d,12,x+10*d,11,x+9*d,16,x+6*d,19,x+2*d,19)
    line('b1ea54',x+5*d,13,x+9*d,12)
    line('247b64',x+3*d,18,x+7*d,15)
  }
  const petals=[[89,10],[94,14],[92,17],[86,17],[84,14]]
  for(let [x,y] of petals) oval(x,y,4,4,ink)
  for(let [x,y] of petals) oval(x,y,3,3,'de3963')
  for(let [x,y] of petals) {
    oval(x,y-1,3,2,'ff7390')
    bar(x-1,y-2,2,'ffbec1')
  }
  oval(89,14,3,3,'912d50');oval(89,14,2,2,'ffb531');oval(88,13,1,1,white)
  // Sailpup. A curled tail and a pair of golden-edged fin ears.
  const navy='373a7e', blue='3667ce', azure='359cf1', aqua='60daf9', cream='fff6c4', shade='efb987'
  poly(blue,ink,18,61,9,60,6,57,4,51,5,47,10,51,11,47,15,52,15,56,22,55)
  poly(azure,null,6,53,6,49,10,53,12,50,14,53,13,56,10,57)
  line(aqua,6,50,8,52);bar(10,57,3,navy)
  oval(28,61,14,13,ink);oval(28,61,13,12,navy)
  oval(26,60,11,10,blue);oval(24,58,8,6,azure)
  poly(azure,ink,29,39,29,33,32,29,38,26,38,31,42,30,41,36,38,40)
  poly(yellow,null,31,33,34,29,37,28,36,33,40,32,39,34,34,36)
  poly(blue,null,31,36,36,34,40,34,38,38,33,38)
  // Near profile with one bright eye.
  poly(azure,ink,17,43,19,38,25,34,31,33,38,35,43,39,45,44,49,45,48,49,44,52,38,54,27,55,20,51)
  poly(blue,null,18,44,24,40,27,46,33,49,40,50,37,53,27,54,21,50)
  poly(navy,null,19,46,25,47,29,51,34,52,33,54,27,54,21,50)
  poly(cream,null,32,51,36,46,40,47,44,45,48,46,47,49,43,51,38,53)
  poly(shade,null,33,51,38,52,44,50,43,51,38,53)
  oval(41,43,2,3,ink);bar(41,41,2,white);dot(41,45,'9363b7')
  bar(46,45,3,ink);bar(47,46,2,ink);bar(44,49,2,ink)
  bar(36,46,3,'ff987d')
  poly(aqua,null,24,36,31,34,36,35,39,37,31,36,26,38)
  bar(32,38,3,white);dot(35,39,white)
  // The near fin sweeps down and back.
  poly(blue,ink,29,42,25,37,18,33,10,32,7,32,10,37,14,40,9,40,12,44,18,47,16,49,23,49,27,47)
  poly(yellow,null,9,33,17,34,22,36,16,36,20,40,14,39,11,37)
  poly(peach,null,12,41,17,41,22,44,17,44,19,46,15,44)
  poly(azure,null,18,37,24,38,28,42,26,45,19,42,24,42)
  bar(12,34,4,white);bar(21,39,3,aqua);line(navy,19,48,25,46)
  // An ochre ruff wraps around the back of the neck.
  poly(peach,ink,17,48,22,51,30,52,38,54,43,53,42,56,39,58,34,59,32,57,25,58,21,55,15,55,17,52,14,50)
  poly(yellow,null,17,49,22,52,29,53,37,55,41,55,38,56,30,55,26,56,22,54,17,54,19,52)
  bar(21,52,4,white);bar(26,53,3,white)
  poly(blue,ink,31,62,34,60,40,58,45,56,44,60,40,63)
  line(aqua,35,60,43,57)
  bar(21,60,3,aqua);bar(20,61,3,aqua);bar(26,61,2,aqua)
  return rows
}
