import {TextRenderable} from '@opentui/core'
import {display, videoModes, layouts} from '../display.mjs'
import {submitPicture} from '../video.mjs'
import {cellTools} from '../../ui/layouts/layout.mjs'
import {overlay} from '../../ui/feedback.mjs'
import {isPackedPicture} from '../../contracts/receipt.mjs'

const busyLimit = 3

export function pictures(renderer, state, metrics) {
  const footer = new TextRenderable(renderer, {
    position: 'absolute', height: 1, wrapMode: 'none', zIndex: 1, fg: '#9beac9', visible: false
  })
  renderer.root.add(footer)
  let game, screen, blocked = false, busy = 0
  function clear() {
    screen?.remove()
    game = screen = undefined
    footer.visible = blocked = false
    busy = 0
  }
  async function show({frame, kind, pane, video = 'Sharp', layout = 'Fit', hideHud, smooth,
    label = '', shortLabel, force, frameNumber, toast, retryKey='G'}) {
    if (!isPackedPicture(frame) || !videoModes.includes(video) || !layouts.includes(layout) || !pane)
      throw Error('Invalid picture.')
    const {width, height, pixels, aspect} = frame
    if (width !== game?.width || height !== game?.height || aspect !== game?.aspect) {
      clear()
      game = {width, height, pixels:pixels.slice(), aspect}
      screen = display(renderer, game)
    } else game.pixels.set(pixels)
    if (hideHud && toast && video!=='Blocks') overlay(game,toast)
    for (let attempt = 0; attempt < 2; ++attempt) {
      const before = state()
      const target = blocked ? {...pane, protocol: 'blocks', reason: 'Upload failed'} : pane
      const info = screen.draw({layout, video, smooth}, frameNumber, hideHud, force || attempt, target)
      // Leave the footer with its picture. The next ordinary pull supplies
      // the newest pixels. Required pictures need a complete write now.
      if (info.skipped && kind === 'ordinary' && ++busy < busyLimit) {
        metrics?.skip()
        return {...info, submitted: false, outcome: 'busy'}
      }
      const blockToast = hideHud && info.protocol==='blocks' && !!toast
      const method = info.reason && (retryKey ? info.method.replace('retry G','retry '+retryKey)
        : info.method.replace('retry G','Pause to retry'))
      const feedback = [method,
        info.box.reason || (info.box.gridAdjusted?'Adjusted to grid':'')].filter(Boolean).join(' · ')
      const tools=cellTools(renderer.widthMethod)
      let text = [feedback,blockToast?toast:label].filter(Boolean).join('   ') || info.method
      if (!blockToast && shortLabel && tools.width(text)>renderer.width) {
        // Keep wake, pause and detach readable before spending cells on grid rounding.
        const tight = [method || info.box.reason, shortLabel].filter(Boolean).join(' ')
        const retry = method && info.protocol === 'blocks' &&
          'Blocks · '+(retryKey ? 'retry '+retryKey : 'Pause to retry')+' '+shortLabel
        text = tools.width(tight) <= renderer.width ? tight
          : retry && tools.width(retry) <= renderer.width ? retry : shortLabel
      }
      footer.visible = !hideHud || !!info.notice || blockToast || !!info.box.reason
      footer.content = tools.clip(
        text.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu,''),renderer.width)
      footer.top = renderer.height - 1
      const success = !info.skipped && await submitPicture({renderer, state, before,
        timeout: kind === 'ordinary' ? null : undefined,
        failed: () => info.protocol !== 'blocks' && screen.failed})
      if (success) {
        busy = 0
        metrics?.submitted()
        return {...info, submitted: true}
      }
      metrics?.skip()
      if (info.protocol === 'blocks') break
      blocked = true
    }
    throw Error('No complete terminal picture.')
  }
  return {clear, show}
}
