import { FrameBufferRenderable, RGBA, rgbToHex } from '@opentui/core'

// The live view and the exported previews take exactly the same drawing path.
export function paintCells(canvas, cells) {
  const colors = new Map()
  function color(hex) {
    if (!colors.has(hex)) colors.set(hex, RGBA.fromHex(hex))
    return colors.get(hex)
  }

  cells.forEach((row, y) => {
    row.forEach(([char, fg, bg], x) => {
      canvas.frameBuffer.setCell(x, y, char, color(fg), color(bg))
    })
  })
  canvas.requestRender()
}

export async function capture(cells) {
  const { createTestRenderer } = await import('@opentui/core/testing')
  const size = { width: cells[0].length, height: cells.length }
  const test = await createTestRenderer(size)
  try {
    const canvas = new FrameBufferRenderable(test.renderer, size)
    test.renderer.root.add(canvas)
    paintCells(canvas, cells)
    await test.renderOnce()
    return test.captureSpans().lines.map(({ spans }) =>
      spans.flatMap(({ text, fg, bg }) => {
        const ink = rgbToHex(fg)
        const paper = rgbToHex(bg)
        return Array.from(text, char => [char, ink, paper])
      }),
    )
  } finally {
    await test.dispose()
  }
}
