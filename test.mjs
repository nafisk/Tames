import {createTestRenderer} from '@opentui/core/testing'
import {showPreview} from './ui/preview.mjs'
import {previewCells,styles} from './cells.mjs'
import {equal,ok} from 'node:assert/strict'

const test=await createTestRenderer({width:120,height:41})
const {renderer,mockInput,renderOnce,captureCharFrame}=test
try {
  showPreview(renderer)
  await renderOnce()
  for(let j=0;j<2;j++){
    if(j)mockInput.pressKey('v')
    for(let i=0;i<4;i++){
      mockInput.pressKey(String(i+1))
      await renderOnce()
      const frame=captureCharFrame().split('\n')
      ok(frame[40].includes(styles[i]))
      ok(frame[40].includes(j?'Battle':'Field'))
      const expected=previewCells(i,j,0)
      for (let row=0;row<40;row++)
        equal(frame[row],expected[row].map(a=>a[0]).join(''))
    }
  }
  mockInput.pressArrow('right')
  await renderOnce()
  ok(captureCharFrame().includes('Daylight'))
  mockInput.pressArrow('left')
  await renderOnce()
  ok(captureCharFrame().includes('Midnight'))
  test.resize(80,24)
  await renderOnce()
  ok(captureCharFrame().includes('Midnight'))
  ok(captureCharFrame().split('\n').slice(0,23).some(line=>line.trim()))
  test.resize(140,51)
  await renderOnce()
  ok(captureCharFrame().includes('Midnight'))
  console.log('Verified 8 live views, key bindings and resize behavior.')
} finally {await test.dispose()}
