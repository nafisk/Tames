import {registerHooks} from 'node:module'
import {videoCounters as counters} from '../../src/contracts/metrics.mjs'
import {frameDelivery} from '../../src/runtime/frames.mjs'
import {presentFirst} from '../../src/app/startup.mjs'

// The forked renderer must see the same terminal as the in-process probe.
export function terminalEnvironment(t, program = 'xterm') {
  for (const key of ['TERM_PROGRAM','TERM','TMUX','STY','ZELLIJ','OPENTUI_GRAPHICS','NO_COLOR','COLORTERM']) {
    const previous = process.env[key]
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
    delete process.env[key]
  }
  Object.assign(process.env, {TERM_PROGRAM:program, TERM:'xterm-256color'})
}

export function memoryPaint(message) {
  const {action, epoch, paneRevision, sequence, session, branch, geometry, ticket, kind} = message
  const {columns, rows} = message.pane?.state ?? {columns: 80, rows: 24}
  const tiny = columns < 12 || rows < 5
  return {action, epoch, paneRevision, sequence, session, branch, geometry, ticket, kind,
    columns, rows, tiny, accepts: !tiny, submitted: true, actual:{columns, rows, pixels:message.pane?.state?.pixels}}
}

// Headless tests use a memory sink with the same receipt contract. The
// separate PTY checks exercise actual OpenTUI writer completion.
export async function presentToMemory({request, ready}) {
  const delivery = frameDelivery({async request(type, message) {
    if (type !== 'frame' || !message.frame.pixels.length) throw Error('No frame.')
    return memoryPaint(message)
  }})
  return presentFirst({request, ready}, delivery, {pane: {epoch: 1}})
}

// The controller and the view share the system monotonic clock. The PTY
// reader has its own timestamps and can split or combine native writes.
const now = () => Number(process.hrtime.bigint()) / 1e6

// Only the settings fixture preloads this URL in its forked view. Decorate
// the counter fed by measureWriter, keeping fd 1 and the IPC receipts intact.
if (import.meta.url.endsWith('?writer') && process.send) {
  const view = new URL('../../src/terminal/view/view.mjs', import.meta.url).href
  registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === view && specifier === '../../contracts/metrics.mjs')
        return {url:import.meta.url, shortCircuit:true}
      return next(specifier, context)
    }
  })
}

export function videoCounters() {
  const totals = counters(), writes = []
  return {
    ...totals,
    written(bytes) {
      if (bytes > 0) writes.push([bytes, now()])
      totals.written(bytes)
    },
    report:() => ({...totals.report(), viewPid:process.pid, writes:writes.splice(0)})
  }
}

async function traceSettings(root) {
  if (!root || root !== process.env.TAMES_HOME || !process.stdin.isTTY) throw Error('Use settings-pty.py.')
  const {settingsMenu} = await import('../../src/app/preferences.mjs')
  const {paintScreen} = await import('../../src/ui/screen.mjs')
  const {inputFocus} = await import('../../src/ui/controls/focus.mjs')
  const candidate = process.argv[3] === 'candidate'
  const {openMeasuredTerminal, openCandidateTerminal} = await import('../../src/terminal/session.mjs')
  let delayed = false, feedback, output
  const focus = inputFocus({owner:'menu', source:'kitty', resolve:() => {}})
  let owner, pane, page, fatal, closing = false, queue = Promise.resolve()

  function fail(error) {
    if (fatal) return
    fatal = error
    closing = true
    owner?.force('controller')
    page?.close?.().catch(() => {})
    feedback?.close()
  }

  async function paint(key, keyMs, stallMs) {
    const model = page.model, item = model.items[model.selected]
    const {preview, report} = page
    const result = await paintScreen(owner.view, focus, model)
    if (!result.visible || !result.accepts || page.report.temporaryOnly) throw Error('Settings unavailable.')
    page.painted(result)
    const {bytes, writes, viewPid} = await owner.view.request('metrics')
    if (viewPid !== owner.view.pid || !process.stdin.isRaw) throw Error('Missing writer or raw input.')
    // The measured timestamps belong to the native writes above. Finish
    // persistence before the PTY sends its next independent sample.
    await page.drain?.()
    if (page.report.temporaryOnly || report.requested[item.id] !== page.report.requested[item.id])
      throw Error('Settings write did not match the displayed value.')
    process.stderr.write(JSON.stringify({key, keyMs, stallMs, viewPid, writes, totalBytes:bytes,
      source:report.source[item.id], note:model.description,
      mode:pane.protocol, row:result.selectedRow + 1, field:item.id, label:item.label, meter:item.meter, value:item.action,
      requested:report.requested[item.id], effective:preview.actual[item.id],
      requestedRenderer:report.requested.video, renderer:preview.plan.video,
      size:preview.size, reason:preview.reasons[item.id] ?? preview.reasons.video}) + '\n')
  }

  const prior = process.env.NODE_OPTIONS
  process.env.NODE_OPTIONS = [prior, '--import=' + import.meta.url + '?writer'].filter(Boolean).join(' ')
  try {
    const openTerminal = candidate ? openCandidateTerminal : openMeasuredTerminal
    owner = await openTerminal({
      output:{measure:true},
      pane:{report(reading) { pane = reading }},
      onInput(event) {
        const keyMs = now(), accepted = performance.now()
        const command = focus.route(event, keyMs)
        if (command?.type !== 'ui') return
        const key = command.key.name
        queue = queue.then(async () => {
          if (closing || !page) return
          if (key === 'q') {
            closing = true
            await page.close?.()
            if (feedback) {
              const ready = await output.ready
              await feedback.close()
              if (!ready) throw Error('Missing offline menu output.')
            }
            await owner.close()
            return
          }
          // Enter adjusts the same field. Hold this negative control after key
          // receipt, before the edit can reach the writer.
          const stallMs = (candidate ? !delayed && key === 'right' : key === 'return') ? 100 : 0
          if (stallMs && !candidate) {
            const until = keyMs + stallMs
            while (now() < until) await new Promise(resolve => setTimeout(resolve, Math.ceil(until - now())))
          }
          const finish = feedback?.begin(page,command,accepted)
          const next = await page.handle(command)
          if (next?.screen === 'settings') page = next
          else if (next?.kind !== 'paint') throw Error('Unexpected settings action.')
          feedback?.update(page,undefined,true)
          finish?.(next,page)
          await paint(key, keyMs, stallMs)
        }).catch(fail)
      }
    })
  } finally {
    if (prior === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = prior
  }

  try {
    pane = await owner.measured
    focus.keyboard(pane.source, now())
    // Exercise a stable frozen preview without a player or a game save.
    const frame = pane.protocol !== 'blocks' ? {id:'probe', width:240, height:160,
      pixels:Uint32Array.from({length:240*160}, (_, i) => i % 240 < 120 ? 0xff22bb66 : 0xffcc0044)} : undefined
    if (candidate) {
      const {candidateSettings} = await import('../../src/app/graphics-settings.mjs')
      const {menuSettings} = await import('../../src/app/settings-owner.mjs')
      const {menuFeedback, warmMenuAudio} = await import('../../src/app/menu-audio.mjs')
      feedback = menuFeedback({root, open:() => output = warmMenuAudio({offline:true})})
      page = await candidateSettings({root, pane, create(options, changed) {
        const writer = menuSettings(options, changed)
        return {...writer, async command(request) {
          if (!delayed && request.op === 'edit') {
            delayed = true
            await new Promise(resolve => setTimeout(resolve, 100))
          }
          return writer.command(request)
        }}
      }})
      feedback.update(page,undefined,true)
    } else page = await settingsMenu({root, pane, frame})
    await paint('open', null, 0)
    const closed = await owner.closed
    if (fatal) throw fatal
    if (!closed.clean) throw Error('Unclean settings shutdown.')
  } catch (error) {
    fail(error)
    await owner.closed
    throw fatal ?? error
  }
}

if (import.meta.main) {
  traceSettings(process.argv[2]).catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}
