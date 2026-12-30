import {lockGame} from '../data/lock.mjs'
import {checkRunnerFields, checksum, fingerprintId} from '../contracts/records.mjs'
import {windowsAudio} from '../systems/registry.mjs'
import {recoveryFailure} from '../data/storage/recovery.mjs'
import {inputTimeline} from './playback.mjs'
import {gameRunner} from './runner.mjs'
import {lifecycle} from './lifecycle.mjs'
import {gameAudio, stereoOutput} from './audio.mjs'
import {checkpointService, slotCommandsV2} from './checkpoints.mjs'
import {measurements} from './metrics.mjs'
import {acceptsPresentation, firstPresentation, isPackedPicture} from '../contracts/receipt.mjs'
import {requireCapability, sameMode} from '../systems/adapter.mjs'
import {sealSnapshot} from '../contracts/snapshot.mjs'
import {saveProfile} from '../systems/mgba/compat.mjs'
import {captureMoment} from './snapshot.mjs'
import {trialChannel} from './trial.mjs'

const [role, session, branch, extra] = process.argv.slice(2)
if (import.meta.main || role !== 'runner' || !process.send || !session || !branch || extra !== undefined)
  throw Error('Private game channel required.')

let systems, loadAdapter, bindSound, readStats, launchWorker
let trials
let player, lock, runner, life, timer, frame, audio, saves, input, memoryFlush
let modeEpoch = 1
let metrics, restored = false, pendingPicture, activity, finalReceipt
let activate, reopen, parked, rollback = false
let slotAction, slotPending, slotPicture
let sequence = 0, last = 0, clock = 0, scripted = false, ended = false
const monotonic = () => Number(process.hrtime.bigint()) / 1e6
const origin = monotonic()
let deadline, position, progress, sending = false

// Keep at most one message in flight and one completed step behind it.
// Neither the scripted clock nor the view's delivery rate measures liveness.
function flushProgress() {
  if (sending || !progress || ended || !process.connected) return
  sending = true
  process.send(progress, error => {
    sending = false
    if (error) return void stop(1)
    flushProgress()
  })
  progress = undefined
}
const now = () => scripted ? clock : monotonic() - origin

async function release(abandon = false) {
  clearTimeout(timer)
  await trials.close()
  try {
    try { audio?.close() } finally { player?.close() }
  } finally {
    player = undefined
    try { await saves?.close({abandon}) }
    finally { lock?.close(); lock = undefined }
  }
}
async function stop(code = 0) {
  if (ended) return
  ended = true
  slotPicture?.resolve()
  process.exitCode = code
  setTimeout(() => process.exit(1), 1500).unref()
  if (player) life?.event('detach')
  // A lost controller must not release the lock under an in-flight flush.
  if (memoryFlush) await memoryFlush.catch(() => {})
  try { await release(true) }
  catch { process.exitCode = 1 }
  finally { if (process.connected) process.disconnect() }
}

async function advance(until) {
  const timing = await runner.advance(until)
  if (!timing.paused && frame?.pixels) saves?.automatic(timing)
}

async function tick() {
  if (ended || !player) return
  try {
    if (!runner.status().paused) await advance()
    if (!ended && player) timer = setTimeout(tick, runner.status().paused ? 16 : 2)
  } catch { stop(1) }
}

// A slot transition holds the ordered command queue until the controller
// returns the view's receipt. The worker verifies the picture and ticket.
async function presentSlot(picture) {
  if (ended || !process.connected) throw Error('Controller disconnected.')
  const proof = slotPicture = {...Promise.withResolvers(), sequence, transitionId:picture.branch}
  try {
    process.send({type:'slot-picture', session, branch, sequence, picture},
      error => { if (error) proof.reject(error) })
    return await proof.promise
  } finally { slotPicture = undefined }
}

function parkCore() {
  clearTimeout(timer)
  try { audio?.close() } finally { player?.close(); player = undefined }
}

async function open(data) {
  if (sequence !== 1 || !['play', 'recovery'].includes(data.purpose) ||
      !Number.isFinite(data.origin) || !(data.rom instanceof Uint8Array) ||
      data.rom.buffer instanceof SharedArrayBuffer) throw Error('Invalid open.')
  if (!Buffer.isBuffer(data.rom))
    data.rom = Buffer.from(data.rom.buffer,data.rom.byteOffset,data.rom.byteLength)
  scripted = data.scripted === true
  checkRunnerFields(data,!!launchWorker)
  const {game, descriptor} = systems.verifyBoundary(data.identity, {rom:data.rom})
  if (game.system !== data.system) throw Error('Wrong system for the selected game.')
  const adapter = await loadAdapter(game.system)
  if (adapter.profile !== descriptor.profile) throw Error('Unexpected adapter profile.')
  if (ended) return
  const openPlayer = () => adapter.open(data.rom, {boundary:data.identity})
  if (data.measure) metrics = measurements()
  // Match the worker's active serializer. Historical GBA sources still
  // need the compatibility reader and the driver's explicit route check.
  const lookup = (system, build) => system === game.system && fingerprintId(build) === data.identity.buildId
    ? systems.saveProfile(system, build) : saveProfile(system, build)
  const storage = {session, root: data.root, game, metrics, trials, lookup, onFailure() {
    // Slot failures have their own retry and confirmed exit while parked.
    if (!life || ended || slotPending?.v2) return
    life.event('saveFailed')
    if (process.connected) process.send({type:'save-failure', session, branch, position, status:life.status(),
      audio:audio.status(), saves:saves.status()}, error => { if (error) stop(1) })
  }}
  if (data.route) {
    // Legacy verification may open a temporary core. It must finish and
    // close before the live core acquires the native instance.
    if (!adapter.probeBuild) throw Error('This system cannot open a cartridge route.')
    const {build} = adapter.probeBuild()
    systems.verifyBoundary(data.identity, {build})
    saves = await checkpointService(null, {...storage, build, route:data.route, standby:data.standby, launch:launchWorker})
    if (ended) return release(true)
  } else if (data.standby) {
    if (adapter.probeBuild) throw Error('A verified route is required for a game reservation.')
    lock = lockGame(game,data.root)
  }
  activate = async () => {
    activate = undefined
    if (data.standby && saves) await saves.activate()
    if (ended) return release(true)
    player = openPlayer()
    if (saves) saves.attach(player)
    else saves = await checkpointService(player, {...storage, launch:launchWorker})
    if (ended) return release(true)
    if (!saves && !lock) lock = lockGame(game,data.root)
    return start(data, adapter, game, saves?.takeResume())
  }
  reopen = (resume,menuReasons) => {
    pendingPicture = undefined
    player = openPlayer()
    rollback = !menuReasons
    if (rollback) {
      saves.attach(player)
      return start(data, adapter, game, resume)
    }
    try {
      start({...data,resumePaused:menuReasons.includes('wake')},adapter,game,resume)
      life.event('menu')
      if (menuReasons.includes('blur')) life.event('blur')
      if (menuReasons.includes('tiny')) life.event('resize',{columns:0,rows:0})
      life.event('presented')
      return player
    } catch (error) {
      parkCore()
      throw error
    }
  }
  let commands
  slotAction=async request=>{
    const {action}=request
    const timing=life.status()
    if (!timing.reasons.includes('menu') || timing.reasons.some(r=>['present','switch','shutdown'].includes(r)) ||
        (saves?.status().failed && !slotPending?.v2) || finalReceipt) throw Error('Pause before using slots.')
    if (!slotPending) {
      const details=player.describe()
      requireCapability(details,'slots')
      if (['exit','copy','retry'].includes(action)) return {status:'unavailable'}
      if (action==='read') {
        const {payloads,clock,cartridge}=player.capture()
        const result=await saves.slots({action})
        return {...result,game,clock,cartridge,portable:details.portableMemory,
          size:payloads.battery?.length ?? 0,bytes:Object.values(payloads).reduce((n,b)=>n+b.length,0)}
      }
    } else if (action==='copy' && !slotPending.v2) {
      return saves.slots({action,destination:request.destination})
    } else if (action!=='retry') return {status:'uncertain'}

    if (saves.transition) {
      commands ??= slotCommandsV2(saves, {rom:data.rom, present:presentSlot, lookup,
        paused:() => ({player, timing:life.status()}), park:parkCore,
        reopen:position => reopen(position, life.status().reasons)})
      slotPending = {v2:true}
      const result = await commands(request)
      if (result.status !== 'uncertain') slotPending = undefined
      return result
    }
    if (!slotPending) {
      const details=player.describe()
      const transfer=['load','undo','trial','adopt'].includes(action)
      if (['inspect','trial','adopt'].includes(action)) requireCapability(details,'import-memory')
      if (action==='export' && request.kind==='cartridge') requireCapability(details,'export-memory')
      await saves.drain()
      const at={frameNumber:timing.frameNumber,activeMs:timing.activeMs,capturedAt:Date.now()}
      const capture=transfer || ['save','replace','export'].includes(action)?
        captureMoment(player,at,lookup):undefined
      request={...request,timing:at,rom:transfer?data.rom:undefined,
        snapshot:capture && sealSnapshot(capture,lookup)}
      if (transfer) {
        // The worker keeps the lock during a read-only trial. Keep the
        // sealed source until the trial exits and publication is certain.
        slotPending={...at,snapshot:request.snapshot}
        parkCore()
        saves.releaseCore()
      } else slotPending={}
    }
    const result=slotPending.decided ?? await saves.slots(request)
    if (result.status==='uncertain') return result
    if (!player) {
      const position=result.position ?? slotPending
      for (const [part,bytes] of Object.entries(position.snapshot.payloads))
        if (!Buffer.isBuffer(bytes)) position.snapshot.payloads[part]=Buffer.from(bytes)
      // Never repeat a committed load when reopening the local core fails.
      try { saves.attach(reopen(position,timing.reasons)) }
      catch {
        slotPending.decided=result
        parkCore()
        saves.releaseCore()
        return {status:'uncertain'}
      }
      delete result.position
    }
    slotPending=undefined
    return result
  }
  return data.standby ? {game, identity:data.identity, reserved:true, switchTag:saves?.switchTag} : activate()
}

function start(data, adapter, game, resume) {
  if ((data.route?.launchSlot || data.route?.resume) && !resume)
    throw Object.assign(Error('Missing saved position.'),{code:'EMISSINGCHECKPOINT'})
  if (resume) {
    restored = true
    try {
      frame = player.restore(resume.snapshot)
      if (!isPackedPicture(frame) || checksum(frame.pixels) !== resume.snapshot.hashes.frame)
        throw Error('Invalid restored picture.')
    } catch (cause) {
      const reason = {EINCOMPATIBLE:'incompatible', EIDENTITY:'wrong-game', EMEMORY:'memory-mismatch',
        ECLOCK:'memory-mismatch'}[cause.code] ?? 'damaged-checkpoint'
      throw Object.assign(Error('Could not restore this position.', {cause}),
        {code:'ERECOVERY', report:recoveryFailure(reason,{operation:'resume'})})
    }
  }
  const report = saves?.preparation?.settings
  const settings = report?.actual
  input = inputTimeline(adapter.profile, {controllerOrigin: data.origin,
    onApplied: edge => metrics?.applied(edge, now()),
    runnerOrigin: scripted ? 0 : origin, speedMode: settings?.speedMode ?? data.speedMode})
  const omitted = process.platform === 'win32' && !windowsAudio
  const output = stereoOutput(omitted ? 'silent' : data.audioSink ?? (scripted ? 'silent' : 'device'), bindSound)
  try {
    audio = gameAudio(player, {output, preferences:settings ? undefined : data.preferences, now})
    if (settings) audio.configure(settings, report.audioLimits)
  } catch (error) { output?.close(); throw error }
  position = sequence
  progress = undefined
  runner = gameRunner(player, {input, now, paused: true, resumed: !!resume, canStep: audio.canStep, metrics,
    frameNumber: resume?.frameNumber, activeMs: resume?.activeMs,
    onSpeed: audio.speed, onSleep: audio.reset, onFrame(value, {frameNumber}) {
      progress = {type:'progress', session, branch, position, frameNumber, completedAt:monotonic()}
      flushProgress()
      if (frame && !sameMode(frame, value)) ++modeEpoch
      frame = value
      const {fps, sampleRate, channels} = value
      audio.write(value.samples, {fps, sampleRate, channels})
    }})
  life = lifecycle(runner, {resumePaused: rollback || data.resumePaused || data.purpose === 'recovery',
    resetAudio: audio.pause, control:(edge,fresh) =>
      !!settings && ['video','layout','smooth','statusRow'].includes(edge.action) || audio.control(edge,fresh)})
  if (!scripted) timer = setTimeout(tick, 0)
  return {game, identity:data.identity, info: player.describe(), resumed: !!resume, preparation: saves?.preparation,
    ...(metrics && {clockOffset: (scripted ? 0 : origin) - data.origin})}
}

function reply(command, type, fields, done) {
  if (ended || !process.connected) return
  const {action, sequence} = command
  process.send({session, branch, position, sequence, action, type, status: life?.status(), audio: audio?.status(),
    saves: saves?.status(), activity, ...fields},
    error => error ? stop(1) : done?.())
}

async function dispatch(command) {
  if (ended) return
  const {action, at, data} = command
  if (command.session !== session || command.branch !== branch ||
      command.sequence !== sequence + 1 || !Number.isFinite(at) || at < last) {
    // Never acknowledge a replay under a currently outstanding operation ID.
    return
  }
  ++sequence
  deadline = command.deadline ?? monotonic()+10000
  last = at
  if (scripted) clock = at
  try {
    if (action === 'open') {
      const ready = await open(data)
      return reply(command, 'ready', ready)
    }
    if (action === 'activate' && activate) return reply(command, 'ready', await activate())
    if (parked && action === 'status') return reply(command,'result',{parked:!player})
    if (parked && action === 'event' && ['blur','focus','resize'].includes(data.type)) {
      life.event(data.type,{...data,at})
      return reply(command,'result',{parked:true})
    }
    if (parked && action === 'rollback') {
      const reasons = life.status().reasons
      const ready = reopen(parked)
      if (reasons.includes('blur')) life.event('blur')
      if (reasons.includes('tiny')) life.event('resize',{columns:0,rows:0})
      parked = undefined
      return reply(command,'ready',ready)
    }
    if (parked && action === 'release-source') {
      await release()
      return reply(command,'result',{released:true}, () => stop())
    }
    if (slotPending && action==='event' && ['blur','focus','resize'].includes(data.type)) {
      life.event(data.type,{...data,at})
      // A pending slot action owns recovery. A focus event cannot start
      // a competing live-save recovery while the core is parked.
      return reply(command,'result',{pending:true, ...(slotPending.v2 && {saves:undefined})})
    }
    if (action==='slots' && slotPending && data.action==='exit' && data.confirmed==='exit') {
      await release(true)
      return reply(command,'result',{result:{status:'discarded'}},()=>stop())
    }
    if (action==='slots' && slotAction && !parked) return reply(command,'result',{result:await slotAction(data)})
    if (slotPending) {
      if (action==='status') return reply(command,'result',{pending:true})
      throw Error('Resolve the slot change before continuing.')
    }
    if (!player) throw Error('No open game.')
    if (finalReceipt && !['status','close','metrics'].includes(action))
      throw Error('The final save is complete.')
    let result
    switch (action) {
      case 'park': {
        const timing = life.status()
        if (!saves || !timing.reasons.includes('switch') || timing.reasons.includes('present') ||
            !frame?.pixels || saves.status().failed) throw Error('Switch is unavailable.')
        parked = await saves.park(timing)
        parkCore()
        result = {parked:true}
        break
      }
      case 'status': break
      case 'retry-audio': {
        const {reasons} = life.status()
        // A failed stream uses the existing mute retry without editing preferences.
        if (reasons.includes('menu') && !reasons.includes('storage') && !saves?.status().failed && audio.status().failed)
          audio.action('mute')
        break
      }
      case 'settings': {
        if (!saves?.preparation || !life.status().reasons.includes('menu') || saves.status().failed)
          throw Error('Pause before editing settings.')
        const settings=await saves.preference(data)
        if (!settings.needsChoice) {
          audio.configure(settings.actual, settings.audioLimits)
          input.setSpeedMode(settings.requested.speedMode)
        }
        return reply(command,'result',{settings})
      }
      case 'picture': {
        if (!Number.isSafeInteger(data.geometry) || data.geometry < 0) throw Error('Invalid geometry.')
        const {epoch, paneRevision, sequence} = data
        if (data.first) {
          const {reasons} = life.status()
          if (!reasons.includes('present') || reasons.includes('tiny') || reasons.includes('blur') ||
              !Number.isSafeInteger(epoch) || epoch <= 0 || paneRevision !== data.geometry ||
              !Number.isSafeInteger(sequence) || sequence <= 0 ||
              !Number.isFinite(data.deadline)) throw Error('Invalid first presentation.')
          if (!restored && !frame) frame = await runner.boot()
        }
        if (!isPackedPicture(frame)) {
          if (data.first || frame?.pixels) throw Error('Missing or invalid picture.')
          return reply(command, 'result', {result: null, geometry: data.geometry})
        }
        if (data.first) {
          pendingPicture = {...firstPresentation(command, data), deadline:data.deadline}
        }
        const {width, height, aspect, pixels, fps, sampleRate, channels} = frame
        const result = {width, height, aspect, pixels, fps, sampleRate, channels, modeEpoch}
        return reply(command, 'result', {result, geometry: data.geometry})
      }
      case 'metrics': result = metrics?.report(audio.status().metrics); break
      case 'key': {
        if (data.action === 'detach' && data.down) requireCapability(player.describe(), 'detach')
        result = saves?.status().failed ? 'paused' : life.key({...data, at})
        if (result==='control' && saves?.preparation && data.down && !data.repeated &&
            !(data.action==='video' && data.retry===true)) {
          const settings = await shortcut(data.action)
          return reply(command,'result',{result,settings})
        }
        break
      }
      case 'recover': {
        if (!saves?.status().failed || !life.status().reasons.includes('storage'))
          throw Error('No pending save failure.')
        if (data.action === 'confirm-exit') {
          if (data.confirmed !== true) throw Error('Confirmation required.')
          life.event('detach')
          await release(true)
          return reply(command, 'result', {result:{outcome:'discarded'}}, () => stop())
        }
        result = await saves.recover(data.action, life.status(), data.destination)
        if (data.action === 'copy') break
        // Only an initial publication retry has a previously verified paint.
        if (!rollback && life.status().reasons.includes('present')) {
          activity = result
          life.event('presented', {at})
        }
        if (saves.status().closed) finalReceipt = result
        else life.event('cancelDetach', {at})
        life.event('cancelSwitch', {at})
        life.event('resolved', {at})
        break
      }
      case 'event': {
        if (['resume','back'].includes(data.type) && saves?.preparation?.settings.needsChoice)
          throw Object.assign(Error('Choose settings first.'),{code:'ESETTINGS',settings:saves.preparation.settings})
        if (data.type === 'detach') requireCapability(player.describe(), 'detach')
        if (data.type === 'resolved' || data.type === 'saveFailed' ||
            (saves?.status().failed && !['blur','focus','resize'].includes(data.type)))
          throw Error('Resolve the save failure first.')
        if (data.type === 'presented') {
          if (!acceptsPresentation(pendingPicture, data.receipt) ||
              Number(process.hrtime.bigint()) / 1e6 >= pendingPicture.deadline) throw Error('Unverified presentation.')
          // Consume before publication, even if the storage operation fails.
          pendingPicture = undefined
        }
        if (data.type === 'presented' && saves?.preparation && !rollback) {
          try { activity = await saves.publish(life.status()) }
          catch (error) {
            // A switched game's accepted picture already owns publication failures.
            if (!saves.status().failed || !saves.switchTag && ['EIDENTITY','EIMPORT'].includes(error.code)) throw error
            break
          }
        }
        if (['resize', 'blur', 'switch', 'detach'].includes(data.type)) pendingPicture = undefined
        const blur = data.type === 'blur' && !life.status().reasons.includes('blur')
        life.event(data.type, {...data, at})
        if (data.type === 'presented') rollback = false
        if (blur && frame?.pixels && !life.status().reasons.includes('present'))
          saves?.automatic(life.status(), true)
        break
      }
      case 'advance':
        if (!scripted) throw Error('Only scripted playback has an external clock.')
        await advance(clock)
        result = {frame, stats: readStats?.()}
        break
      case 'memory':
        if (!scripted) throw Error('Only scripted playback exposes raw memory.')
        result = player.readMemory()
        break
      case 'close': {
        const info = player.describe()
        if (info.snapshots || data.leaveWithoutSaving !== true) requireCapability(info, 'detach')
        if (saves?.status().failed) throw Error('Resolve the save failure first.')
        if (!info.snapshots && info.memory !== 'none') {
          if (!['home', 'detach'].includes(data.destination)) throw Error('Invalid exit destination.')
          // Keep the frozen menu and game lock available for retry on failure.
          life.event('menu', {at})
          memoryFlush = player.flushMemory(lock)
          try { await memoryFlush }
          finally { memoryFlush = undefined }
          if (ended) return
        }
        life.event('detach')
        let receipt = finalReceipt
        // A parked source already committed play. It can detach at its
        // frozen position while its replacement picture awaits a pane.
        if (info.snapshots && !receipt && saves && frame?.pixels &&
            (rollback || !life.status().reasons.includes('present'))) {
          receipt = await saves.detach(life.status(), data.destination)
          if (receipt.outcome !== 'committed' || !saves.status().closed) throw Error('Unconfirmed detach.')
        }
        await release()
        return reply(command, 'result', {receipt, measurements: metrics?.report()}, () => stop())
      }
      default: throw Error('Unsupported command.')
    }
    reply(command, 'result', {result})
  } catch (error) {
    const opening = (action === 'open' && sequence === 1) || (action === 'activate' && !life)
    if (opening) await release(true)
    reply(command, 'failure', {code: error.code ?? 'ERUNNER', owner:error.owner, report:error.report,
      settings:error.settings, message: opening ?
      'Could not open this game. Check the file, game lock and native build.' :
      'The game process could not perform this operation.', durable: false,
      actions: opening ? ['cancel'] : ['status', 'close']}, opening ? () => stop(1) : undefined)
  }
}

async function shortcut(action) {
  const {requested:values}=saves.preparation.settings
  const next = options=>options[(options.indexOf(values[action])+1)%options.length]
  const changes={}
  if (action==='video') changes.video=next(['sharp','fast','blocks'])
  else if (action==='layout') changes.layout=next(['fit','fill','integer'])
  else if (action==='statusRow') changes.statusRow=!values.statusRow
  else if (action==='smooth') {
    if (values.video==='sharp') changes.smooth=!values.smooth
  } else {
    const {muted,volume}=audio.status()
    const {actual}=saves.preparation.settings
    if (volume!==actual.volume) changes.volume=volume
    if (muted!==actual.muted) changes.muted=muted
  }
  for (const [field,value] of Object.entries(changes)) {
    if (saves.preparation.settings.source[field]!=='flags')
      await saves.preference({op:'edit',scope:'game',field,value})
  }
  return saves.preparation.settings
}

// Only the process entry point provides these bindings. No command can
// replace them or name a file to import.
export function runChild(registry, load, sound, stats, storageWorker) {
  if (systems) throw Error('Runner already started.')
  trials = trialChannel(session,branch,() => sequence,process,() => deadline,registry)
  systems = registry
  loadAdapter = load
  bindSound = sound
  readStats = stats
  launchWorker = storageWorker
  process.once('disconnect', () => stop())
  // The foreground controller owns the final save for process-group signals.
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGQUIT']) process.on(signal, () => {})
  let termination
  process.on('SIGTERM', () => {
    // Repeated signals share the original deadline for publication.
    termination ??= setTimeout(() => stop(1), 2500).unref()
  })
  let ordered = Promise.resolve()
  process.on('message', command => {
    if (trials.receive(command)) return
    if (command?.type === 'slot-receipt') {
      if (slotPicture && command.session === session && command.branch === branch &&
          command.sequence === slotPicture.sequence && command.transitionId === slotPicture.transitionId)
        slotPicture.resolve(command.proof)
      return
    }
    ordered = ordered.then(() => dispatch(command)).catch(() => stop(1))
  })
  if (!process.connected) void stop()
}
