import {openRunner as productionRunner} from './controller.mjs'
import {resolveLaunch, launchResolved, videoOptions} from './launch.mjs'
import {acquirePane, pictureDeadline, presentFirst} from './startup.mjs'
import {recoveryFailure} from '../data/storage/recovery.mjs'

const switching = new WeakSet()

// Keep the original lock and first-picture hold across terminal changes.
// A new measurement can supersede a write, but a failed current write is fatal.
async function restoreSource({runner,delivery,settings}, {pane,view,rollbackPane}) {
  delivery.invalidate()
  const deadline = pictureDeadline(10000)
  const {status,audio} = await runner.request('rollback')
  if (!rollbackPane && status.reasons.some(reason => reason === 'blur' || reason === 'tiny'))
    return {presented:false,deferred:true,status,audio}
  const limit = {deadline:Math.min(deadline, pictureDeadline())}
  for (;;) {
    const current = rollbackPane ? await acquirePane(limit, rollbackPane) : pane
    if (!current) throw Error('Terminal closed during rollback.')
    try {
      const first = await presentFirst(runner,delivery,videoOptions(settings,current),limit)
      if (first.presented) return first
      throw Error('Source presentation changed.')
    } catch (error) {
      if (error.expired || !rollbackPane || view.paneRevision === undefined || view.paneRevision === current.epoch) throw error
    }
  }
}

// Keep the original process (and its writer lock) alive across the entire
// handoff. Only its native core goes away while trying the next game.
export async function switchGame(source, request, options) {
  const {runner, delivery} = source
  if (switching.has(runner)) throw Error('A switch is in progress.')
  switching.add(runner)
  const {setRunner, confirmLeave, resolve = resolveLaunch, openRunner = productionRunner} = options
  const snapshots = runner.ready.info.snapshots
  let candidate, parked = false, left = false, cancelled = false
  try {
    await runner.request('event',{type:'menu'})
    await runner.request('event',{type:'switch'})
    const destination = await resolve(request, {...options,switching:true})
    const result = await launchResolved(async config => {
      // Both the game lock and the storage worker survive activation.
      // No migration or native instance starts during reservation.
      candidate = await openRunner({...config,standby:true})
      if (destination.switchTag && candidate.ready.switchTag !== destination.switchTag)
        throw Object.assign(Error('Destination changed.'),{code:'EHOME'})
      if (snapshots) {
        await runner.request('park')
        parked = true
      } else {
        if (await confirmLeave?.() !== true) {
          cancelled = true
          throw Error('Leave cancelled.')
        }
        setRunner?.(undefined)
        await runner.close({leaveWithoutSaving:true})
        left = true
      }
      delivery.invalidate()
      await candidate.activate()
      return candidate
    }, destination, options)
    if (result.runner) {
      // A first image followed by a save failure belongs to the new
      // game. Its recovery session must retain the new lock.
      try { setRunner?.(candidate) }
      catch (error) {
        // The terminal began shutting down between presentation and
        // adoption. Neither child can rely on its supervisor for cleanup.
        result.delivery.close()
        delivery.close()
        await Promise.all([candidate.disconnect(),runner.disconnect()])
        throw error
      }
      delivery.close()
      if (parked) {
        try { await runner.request('release-source'); await runner.closed }
        catch { await runner.disconnect() }
      }
      return {...result, switched:true}
    }
    await candidate?.disconnect()
    if (left) {
      delivery.close()
      return {screen:'library',error:true,failure:result,switched:false,left:true}
    }
    // A lost reply can leave the source parked even if the controller
    // never observed the commit. Consult its owner after the candidate exits.
    const status = await runner.request('status')
    if (parked || status.parked) {
      try {
        const first = await restoreSource(source,options)
        return {...source,first,switched:false,failure:result}
      } catch {
        delivery.close()
        try { setRunner?.(undefined) }
        finally { await runner.disconnect() }
        return {screen:'recovery',switched:false,error:true,game:source.game,
          report:recoveryFailure('uncertain',{operation:'switch',durability:'verified'})}
      }
    }
    if (status.saves?.failed) return {...source,screen:'recovery',switched:false,report:status.saves.recovery}
    await runner.request('event',{type:'cancelSwitch'})
    return {...source,switched:false,cancelled,failure:cancelled ? undefined : result}
  } catch (error) {
    // A previously admitted autosave can fail between the Library key
    // and the first switch command. Keep that source and its lock live.
    if (!parked && !left && error.session===runner.ready.session && error.saves?.failed) {
      await candidate?.disconnect()
      return {...source,screen:'recovery',switched:false,report:error.saves.recovery}
    }
    throw error
  } finally {
    switching.delete(runner)
  }
}
