import {accessSync, constants, lstatSync, statSync} from 'node:fs'
import {dirname, resolve} from 'node:path'
import {v2Registry, windowsCores} from '../systems/registry.mjs'
import {storageRoot, windowsRoot} from '../data/root.mjs'
import {verifyCurrentFormat} from '../data/upgrade/replay.mjs'
import {inspectBuild, inspectAudio} from './probe.mjs'

function storage(env, path) {
  const windows = process.platform === 'win32'
  const location = path !== storageRoot(env) ? 'Custom save folder'
    : env.TAMES_HOME ? 'TAMES_HOME' : env.TERMGBA_HOME ? 'TERMGBA_HOME'
    : windows ? '%LOCALAPPDATA%\\Tames'
    : process.platform === 'linux' ? 'Linux data folder (tames)' : 'Application Support (termgba)'
  try {
    if (windows) {
      // Preserve the original components for the pinned NTFS walk. Never prepare a store here.
      if (!windowsRoot(path)?.names.size) return {location, status: 'new'}
      if (verifyCurrentFormat(path) !== true) throw Error()
      return {location, status: 'accessible'}
    }
    const root = resolve(path)
    let dir = root, stat
    while (!(stat = lstatSync(dir, {throwIfNoEntry: false}))) {
      if (dirname(dir) === dir) throw Error()
      dir = dirname(dir)
    }
    if (dir !== root && (dir === '/tmp' || dir === '/var')) stat = statSync(dir)
    if (!stat.isDirectory() || (dir === root &&
        (stat.uid !== process.getuid() || (stat.mode & 0o022)))) throw Error()
    accessSync(dir, constants.R_OK | constants.W_OK | constants.X_OK)
    return {location, status: dir === root ? 'accessible' : 'new'}
  } catch {
    return {location, status: 'unavailable',
      fix: windows ? 'Check that your Windows save folder is private and on local NTFS. Keep existing saves intact.'
        : 'Check save folder ownership and permissions or choose a private TAMES_HOME.'}
  }
}

function capability(value, allowed, fix) {
  const status = allowed.includes(value) ? value : 'untested'
  if (status === 'untested') return {status, fix: 'Open Check setup in the game terminal.'}
  return status === 'unsupported' ? {status, fix} : {status}
}

function terminalReport({graphics, pixels, focus, releases}) {
  const size = [pixels?.width, pixels?.height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 65535)
  return {
    graphics: capability(graphics, ['kitty', 'sixel', 'unsupported'], 'Use --video blocks.'),
    pixels: size ? {status: 'measured', width: pixels.width, height: pixels.height}
      : capability(pixels, ['unsupported'], 'Use Blocks or a terminal that reports pixel size.'),
    focus: capability(focus, ['supported', 'unsupported'], 'Pause manually before switching panes.'),
    releases: capability(releases, ['supported', 'unsupported'], 'Use repeat controls or toggle fast-forward.')
  }
}

async function component(probe, fix) {
  try {
    const result = await probe()
    if (['available', 'ready'].includes(result.status)) return result
    if (result.status === 'no-output') return {status: 'no-output',
      fix: 'Choose an output device in your system settings and retry sound.'}
    if (['missing', 'timeout', 'incompatible'].includes(result.status)) return {status: result.status, fix}
  } catch {}
  return {status: 'failed', fix}
}

export async function doctor({env = process.env, root = storageRoot(env), terminal = {}, probes = {},
  liveAudio, liveBuild, registry = v2Registry} = {}) {
  const windows = process.platform === 'win32'
  const {audio:audioPath,...coreProbes} = probes
  const entries = registry.descriptors.filter(entry => entry.status !== 'retired')
  async function measure({system,defaultBuildId}) {
    const fix = windows ? 'Restore the verified Windows build with its matching ' + system.toUpperCase() + ' emulator.'
      : 'Run npm run core from the Tames checkout.'
    if (!registry.authorize(system,'probe').allowed) {
      if (!windows) return {status:'unavailable'}
      return {status:windowsCores?.[system]?.images ? 'incompatible' : 'missing',fix}
    }
    const measured = await component(async () => {
      const result = liveBuild && system === (liveBuild.system ?? 'gba')
        ? liveBuild : await inspectBuild({...coreProbes,system},registry)
      if (result.status !== 'ready') return result
      const {buildId,system:id,...summary} = result
      if (id !== undefined && id !== system || buildId !== undefined && buildId !== defaultBuildId)
        return {status:'incompatible'}
      return summary
    }, fix)
    if (windows && !['ready','missing'].includes(measured.status))
      return {status:'incompatible',fix:measured.status === 'timeout' ? 'Check timed out. Retry tames.exe doctor. ' + fix : fix}
    return measured
  }
  const [results, audio] = await Promise.all([
    Promise.all(entries.map(measure)),
    component(() => liveAudio ?? inspectAudio({audio:audioPath,run:probes.run}), windows
      ? 'Play silently or restore the verified Windows audio adapter.'
      : 'Run npm run core and check system sound settings.')
  ])
  // Preserve the original GBA field for version 1 diagnostic clients.
  const builds = Object.fromEntries(entries.map(({system},i) => [system,results[i]]))
  return {build:builds.gba, builds, storage: storage(env, root), ...terminalReport(terminal), audio}
}
