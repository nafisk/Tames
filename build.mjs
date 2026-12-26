import {readFile,writeFile} from 'node:fs/promises'
import assert from 'node:assert/strict'
import {makeCells, styles} from './cells.mjs'
import {capture} from './renderer.mjs'

const colors=[], glyphs=[]
function index(table, value) {
  let i=table.indexOf(value)
  if(i<0)i=table.push(value)-1
  return i
}
const scenes=[]
for(let s=0;s<2;s++){
  const frames=[]
  for(let i=0;i<styles.length;i++){
    const plan=makeCells(i,s)
    const grid=await capture(plan)
    assert.equal(grid.length,40)
    for(const row of grid)assert.equal(row.length,120)
    assert.deepEqual(grid,plan)
    const bytes=[]
    for(const [ch,fg,bg] of grid.flat()) {
      const g=index(glyphs,ch)
      const a=index(colors,fg),b=index(colors,bg)
      assert(g<256&&a<4096&&b<4096)
      bytes.push(g,a&255,(a>>8)|(b>>8)<<4,b&255)
    }
    frames.push(Buffer.from(bytes).toString('base64'))
  }
  scenes.push(frames)
}
const template=await readFile('viewer.html','utf8')
const html=template.replace('/*__DATA__*/',()=>JSON.stringify({scenes,colors,glyphs,styles}))
await writeFile('compare.html',html)
console.log('Verified 8 OpenTUI captures, 38,400 cells. Wrote compare.html.')
