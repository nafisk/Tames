import {createTestRenderer} from '@opentui/core/testing'
import {showPreview} from '../../src/ui/screens/preview.mjs'
import {previewCells} from '../../src/terminal/cells.mjs'
import {equal,ok} from 'node:assert/strict'

const test=await createTestRenderer({width:120,height:41})
const {renderer,mockInput,renderOnce,captureCharFrame}=test
try {
  showPreview(renderer)
  for(let j=0;j<2;j++){
    if(j)mockInput.pressKey('v')
    await renderOnce()
    const frame=captureCharFrame().split('\n')
    ok(frame[40].includes(j?'Battle':'Field'))
    const expected=previewCells(j,0)
    for(let row=0;row<40;row++)
      equal(frame[row],expected[row].map(a=>a[0]).join(''))
    for(const key of ['1','2','3','4']){
      mockInput.pressKey(key)
      await renderOnce()
      equal(captureCharFrame(),frame.join('\n'))
    }
  }
  for(const [width,height] of [[80,24],[140,51]]){
    test.resize(width,height)
    await renderOnce()
    ok(captureCharFrame().includes('Battle'))
    ok(captureCharFrame().split('\n').slice(0,height-1).some(line=>line.trim()))
  }
  console.log('Verified both live scenes, original colors, controls and resizing.')
} finally {await test.dispose()}
