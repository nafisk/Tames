import {TextRenderable} from '@opentui/core'
import {display, videoModes, layouts} from '../display.mjs'
import {submitPicture} from '../video.mjs'
import {cellTools} from '../../ui/layouts/layout.mjs'
import {overlay} from '../../ui/feedback.mjs'

export function pictures(renderer, state, metrics) {
  const footer = new TextRenderable(renderer, {
    position: 'absolute', height: 1, wrapMode: 'none', zIndex: 1, fg: '#9beac9', visible: false
  })
  renderer.root.add(footer)
  let game, screen, blocked = false
  function clear() {
    screen?.remove()
    game = screen = undefined
    footer.visible = blocked = false
  }
  async function show({frame, kind, pane, video = 'Sharp', layout = 'Fit', hideHud, smooth,
    label = '', shortLabel, force, frameNumber, toast, retryKey='G'}) {
    const {width, height, pixels, aspect} = frame
    if (!(pixels instanceof Uint32Array) || width * height !== pixels.length ||
        ![width, height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 4096) ||
        pixels.length > 4194304 || !Number.isFinite(aspect) || aspect <= 0 || aspect > 64 ||
        !videoModes.includes(video) || !layouts.includes(layout) || !pane)
      throw Error('Invalid picture.')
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
      const blockToast = hideHud && info.protocol==='blocks' && !!toast
      const feedback = [info.reason && info.method.replace('retry G','retry '+retryKey),
        info.box.reason || (info.box.gridAdjusted?'Adjusted to grid':'')].filter(Boolean).join(' · ')
      const tools=cellTools(renderer.widthMethod)
      let text = [feedback,blockToast?toast:label].filter(Boolean).join('   ') || info.method
      if (!blockToast && shortLabel && tools.width(text)>renderer.width) {
        const tight = [feedback,shortLabel].filter(Boolean).join(' ')
        text = feedback && renderer.width < 60 ? shortLabel : tight
      }
      footer.visible = !hideHud || !!info.notice || blockToast || !!info.box.reason
      footer.content = tools.clip(
        text.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu,''),renderer.width)
      footer.top = renderer.height - 1
      const success = !info.skipped && await submitPicture({renderer, state, before,
        timeout: kind === 'ordinary' ? null : undefined,
        failed: () => info.protocol !== 'blocks' && screen.failed})
      if (success) {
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
