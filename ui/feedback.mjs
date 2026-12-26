// Short notices on a hidden status row are painted only into the view's
// copy. Reusing a text row over a terminal image can split the image.
const glyphs={
  A:'25755',B:'65656',C:'34443',D:'65556',E:'74647',F:'74644',G:'34553',H:'55755',
  I:'72227',J:'11152',K:'55655',L:'44447',M:'57755',N:'57775',O:'25552',P:'65644',
  Q:'25573',R:'65655',S:'34216',T:'72222',U:'55557',V:'55552',W:'55775',X:'55255',
  Y:'55222',Z:'71247','×':'05250','%':'51245',
  0:'75557',1:'26227',2:'71747',3:'71717',4:'55711',5:'74717',6:'74757',7:'71111',8:'75757',9:'75717'
}
export function overlay({pixels,width,height},text) {
  const letters=Array.from(text.toUpperCase()).slice(0,Math.floor((width-7)/4))
  if (!letters.length || height<13) return
  const left=width-letters.length*4-6
  for(let y=2;y<11;y++) pixels.fill(0xff101a22,y*width+left,y*width+width-2)
  for(const [i,letter] of letters.entries()) {
    const rows=glyphs[letter]
    if (!rows) continue
    for(let y=0;y<5;y++) for(let x=0;x<3;x++)
      if (rows[y] & 4>>x) pixels[(4+y)*width+left+2+4*i+x]=0xffffbf6b
  }
}
