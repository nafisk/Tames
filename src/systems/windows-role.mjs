import {join} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {isMainThread} from 'node:worker_threads'
import {bridgeRecord, profileModules, windowsCores, windowsImages, windowsView} from './registry.mjs'

const root = join(import.meta.dirname,'../..')
const sessionId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const restricted = ['fs.read','fs.write','child','worker','net']

// The same closed list drives spawn and admission. No library, user path,
// preload, caller-supplied flag or directory permission crosses this boundary.
export function windowsChild({system,defaultBuildId}, role) {
  if (!Object.hasOwn(windowsImages,system) || !['probe','trial','runner'].includes(role))
    throw Error('Unknown Windows core child.')
  const execArgv = ['--experimental-ffi','--no-global-search-paths']
  const env = {SystemRoot:process.env.SystemRoot}
  if (role === 'runner') env.TAMES_CORE_STAMP = defaultBuildId
  else {
    const binding = system === 'nes' ? ['libretro'] :
      ['mgba/load','mgba/candidate','mgba/mgba','mgba/state','mgba/gb-clock','mgba/mgba-input']
    const files = ['registration.json','images/images.dll','images/restrict.dll',
      ...windowsImages[system].map(name => 'images/'+name),
      ...['bindings','records','snapshot'].map(name => 'src/contracts/'+name+'.mjs'),
      ...['adapter','registry','windows','windows-role',...profileModules,...binding]
        .map(name => 'src/systems/'+name+'.mjs'),
      ...(role === 'probe' ? ['src/app/probe.mjs'] :
        ['src/runtime/trial.mjs','src/runtime/frame.mjs','src/systems/cartridge.mjs'])]
    execArgv.push('--permission','--allow-ffi',...files.map(file => '--allow-fs-read='+join(root,file)))
  }
  return {execArgv,env,cwd:root,windowsHide:true,...(role === 'probe' && {argv0:'tames-core-probe'})}
}

// Checking the entry alone cannot distinguish a probe from a game open.
// A runner also checks its own build before opening the first cartridge.
export function windowsChannel(descriptor, operation, child) {
  const {system,defaultBuildId} = descriptor
  const {argv,argv0,send,channel,connected,permission,env,execArgv} = child
  const ipc = typeof send === 'function' && channel && connected
  const stamp = env.TAMES_CORE_STAMP
  let role
  if (argv[1] === join(root,'src/runtime/runner-entry.mjs') && ipc && !permission &&
      argv0 === process.execPath && argv.length === 5 && argv[2] === 'runner' &&
      sessionId.test(argv[3]) && sessionId.test(argv[4]) && argv[3] !== argv[4] &&
      stamp === defaultBuildId && (operation === 'probe' || operation === 'runner')) role = 'runner'
  if (argv.length === 3 && argv[2] === system && stamp === undefined && permission &&
      !restricted.some(scope => permission.has(scope))) {
    if (operation === 'probe' && argv[1] === join(root,'src/app/probe.mjs') &&
        argv0 === 'tames-core-probe' && !send && !channel && !connected) role = 'probe'
    if (operation === 'trial' && argv[1] === join(root,'src/runtime/trial.mjs') &&
        argv0 === process.execPath && ipc) role = 'trial'
  }
  if (!role || !isMainThread || !isDeepStrictEqual(execArgv,windowsChild(descriptor,role).execArgv))
    throw Error('Private Windows core channel required.')
  return role
}

export function windowsRole(descriptor, operation) {
  const role = windowsChannel(descriptor,operation,process)
  if (!windowsView || !windowsCores?.[descriptor.system]?.images || bridgeRecord(descriptor) !== descriptor)
    throw Error('Unregistered Windows core.')
  return role
}

// Keep the synchronous binding closed until the verified Windows loader
// has restricted this child and pinned the entire registered image set.
export function windowsStamp(descriptor, operation, gate) {
  const role = windowsRole(descriptor,operation)
  if (gate.prepareWindowsCore(descriptor,role) !== true) throw Error('Windows core refused.')
  return descriptor.defaultBuildId
}
