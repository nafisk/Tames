import {readFile,writeFile} from 'node:fs/promises'
import assert from 'node:assert/strict'
import {makeCells} from '../../src/diagnostics/scenes.mjs'
import {capture} from '../../src/terminal/renderer.mjs'

// Export the original RGB rows from the same half-blocks OpenTUI displays.
const scenes=[]
for(let scene=0;scene<2;scene++){
  const plan=makeCells(scene)
  const grid=await capture(plan)
  assert.equal(grid.length,40)
  assert.deepEqual(grid,plan)
  const pixels=Buffer.alloc(120*80*3)
  grid.forEach((row,y)=>{
    assert.equal(row.length,120)
    row.forEach(([glyph,fg,bg],x)=>{
      assert.ok(glyph==='▀'||(glyph===' '&&fg===bg))
      const start=(y*2*120+x)*3
      pixels.writeUIntBE(parseInt(fg.slice(1),16),start,3)
      pixels.writeUIntBE(parseInt(bg.slice(1),16),start+120*3,3)
    })
  })
  scenes.push(pixels.toString('base64'))
}
const template=await readFile(new URL('./viewer.html',import.meta.url),'utf8')
const html=template.replace('/*__DATA__*/',()=>JSON.stringify(scenes))
await writeFile(new URL('../../compare.html',import.meta.url),html)
console.log('Verified 2 OpenTUI captures, 9,600 cells. Wrote compare.html.')
