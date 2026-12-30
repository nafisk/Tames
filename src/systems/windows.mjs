// Each role can bind only its fixed, registered images. No caller supplies a path.
import {dlopen, getRawPointer} from 'node:ffi'
import {basename, dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {getEnvironmentData, isMainThread, parentPort, setEnvironmentData, workerData} from 'node:worker_threads'
import {checksum} from '../contracts/records.mjs'
import {bridgeRecord, registry, windowsAudio, windowsCores, windowsImages, windowsView} from './registry.mjs'
import {windowsChannel, windowsRole} from './windows-role.mjs'
import {checkAudioImports, checkFileImports, checkGamepadImage, gamepadImports, checkImageReader, checkViewImports, checkWindowsImports} from './adapter.mjs'

function requireImage(ok, step) {
  if (!ok) throw Error('Windows native check failed at ' + step + '.')
}

const root = join(import.meta.dirname,'../..')
const entry = process.argv[1], argc = process.argv.length
const ipc = process.connected && process.channel && process.send
const standalone = !process.send && !process.channel && !process.connected
const view = isMainThread && ipc && entry === join(root,'src/terminal/view/view.mjs') && argc === 2
const controller = isMainThread && standalone && entry === join(root,'terminal.mjs')
const menu = !isMainThread && standalone && parentPort && workerData?.menuAudio === true &&
  entry === join(root,'src/app/menu-audio.mjs') && argc === 2
const probe = isMainThread && standalone && entry === join(root,'src/systems/audio.mjs') &&
  (argc === 2 || (argc === 3 && process.argv[2] === 'endpoint'))
// Even a build without a linked emulator can restrict an exact child.
// A registered descriptor is separately required before any emulator load.
const restricted = process.permission && windowsChannel({system:process.argv[2]},
  entry === join(root,'src/app/probe.mjs') ? 'probe' : 'trial',process)
const storage = !isMainThread && standalone && parentPort && argc === 2 &&
  entry === join(root,'src/data/player-worker.mjs')
const session = (storage || entry === join(root,'src/runtime/runner-entry.mjs')) &&
  registry.descriptors.find(d => registry.has(d.system) && d.defaultBuildId === process.env.TAMES_CORE_STAMP)
const runner = !storage && session && windowsRole(session,'runner')
const writer = storage && getEnvironmentData('tames.storage')
// Only the explicitly staged player enables devices in a live session.
const combinedPlayer = false
if (runner || storage) {
  const devices = combinedPlayer ? windowsAudio && windowsView?.gamepad && registry.has('nes') :
    !windowsAudio && !windowsView?.gamepad
  requireImage(devices && registry.has('gba') && session && bridgeRecord(session) === session,'private player build')
  if (storage) requireImage(writer && writer.session === workerData?.session &&
    writer.system === session.system && workerData.identity?.system === session.system &&
    workerData.identity.buildId === session.defaultBuildId && Array.isArray(writer.images) &&
    writer.images.length === windowsImages[session.system].length,
    'runner storage channel')
}
const audioOwner = windowsAudio && (menu || probe || runner)
requireImage(windowsView && process.execPath === join(root,'node.exe') && /^[A-Z]:\\/i.test(root) &&
  !process.env.NODE_OPTIONS && !process.env.NODE_PATH &&
  (restricted ? windowsView.restriction : !process.permission && (view || controller || runner || storage || audioOwner) &&
    process.execArgv.length === 2 && process.execArgv[0] === '--experimental-ffi' &&
    process.execArgv[1] === '--no-global-search-paths'), 'private entry')

const wide = text => Buffer.from(text+'\0','utf16le')
const fn = (result,...args) => ({arguments:args,return:result})
const ptr = 'pointer', buf = 'buffer', u32 = 'uint32'
const nullHandle = 0n, systemOnly = 0x800
// Kernel32 is a KnownDLL already mapped for the process. Never take its
// directory from SystemRoot, PATH, the current directory or the caller.
const {functions:k} = dlopen('kernel32.dll',{
  GetSystemDirectoryW:fn(u32,buf,u32),
  GetCurrentProcess:fn(ptr),
  QueryInformationJobObject:fn(u32,ptr,u32,buf,u32,ptr),
  K32EnumProcessModules:fn(u32,ptr,buf,u32,buf),
  GetModuleFileNameW:fn(u32,ptr,buf,u32),
  GetModuleHandleExW:fn(u32,u32,ptr,buf),
  LoadLibraryExW:fn(ptr,buf,ptr,u32),
  GetDriveTypeW:fn(u32,buf),
  GetVolumeInformationW:fn(u32,buf,ptr,u32,ptr,ptr,ptr,buf,u32),
  CreateFileW:fn(ptr,buf,u32,u32,ptr,u32,u32,ptr),
  GetFinalPathNameByHandleW:fn(u32,ptr,buf,u32,u32),
  GetFileInformationByHandle:fn(u32,ptr,buf),
  ReadFile:fn(u32,ptr,buf,u32,buf,ptr)
})
const current = k.GetCurrentProcess()
if (controller || audioOwner || restricted || runner || storage) {
  // Null selects the immediate job. Require the launcher's kill-on-close limit.
  const limits = Buffer.alloc(144)
  requireImage(k.QueryInformationJobObject(nullHandle,9,limits,limits.length,nullHandle) &&
    (limits.readUInt32LE(16) & 0x2000), 'launcher job')
}
function readPath(read) {
  const out = Buffer.alloc(65536), size = read(out,32768)
  requireImage(size && size < 32768,'canonical path')
  return out.toString('utf16le',0,2*size)
}
const system = readPath(k.GetSystemDirectoryW)
const modulePath = handle => readPath((out,size) => k.GetModuleFileNameW(handle,out,size))
const same = (a,b) => a.toLowerCase() === b.toLowerCase()

// Scan all mappings, including duplicate basenames. A name lookup alone
// can select just one of several loaded copies.
const reader = join(root,'images/images.dll'), library = join(root,'inputs/opentui.dll')
const files = join(root,'images/files.dll'), audio = join(root,'images/audio.dll')
const restriction = join(root,'images/restrict.dll'), gamepad = join(root,'images/gamepad.dll')
const privateNames = new Set(['images.dll','opentui.dll','files.dll','audio.dll','restrict.dll','gamepad.dll',
  ...Object.values(windowsImages).flat()])
const pinned = new Map(), length = Buffer.alloc(4)
const menuPins = menu && getEnvironmentData('tames.audio')
function checkModules(shared) {
  const modules = Buffer.alloc(8192), used = Buffer.alloc(4)
  requireImage(k.K32EnumProcessModules(current,modules,modules.length,used) &&
    used.readUInt32LE() && used.readUInt32LE() <= modules.length,'module inventory')
  for (let i=0; i<used.readUInt32LE(); i+=8) {
    const handle = modules.readBigUInt64LE(i), path = modulePath(handle)
    if (path === process.execPath || pinned.get(path) === handle) continue
    if (shared?.has(path)) {
      // Before binding advapi32, pin the exact existing mapping and backing
      // file. Repeat the image checks with owner and ACL below before use.
      const [expected,digest] = shared.get(path)
      requireImage(handle === expected && checksum(pinFile(path,false,false)) === digest,'shared image')
      pinModule(path,handle)
      shared.delete(path)
      continue
    }
    requireImage(same(dirname(path),system) &&
      !privateNames.has(basename(path).toLowerCase()),
      'loaded module')
  }
}

function pinModule(path,handle) {
  const result = Buffer.alloc(8)
  // GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_PIN
  requireImage(handle && (!pinned.has(path) || pinned.get(path) === handle) &&
    (dirname(path) === system ? same(modulePath(handle),path) : modulePath(handle) === path) &&
    k.GetModuleHandleExW(5,handle,result) &&
    result.readBigUInt64LE() === handle,'module pin')
  pinned.set(path,handle)
}

function preload(path) {
  checkModules()
  pinModule(path,k.LoadLibraryExW(wide(path),nullHandle,systemOnly))
}

// Reconstruct paths and digests from the worker's own registration. The
// runner supplies only the handles, in the selected console's fixed order.
const storageImages = storage && windowsImages[session.system].map((name,index) => ({
  path:join(root,'images',name), handle:writer.images[index], digest:windowsCores[session.system].images[name]
}))
if (storage) {
  // Retry can replace the worker after the runner pinned audio. Validate
  // that mapping like the core images, without binding either API here.
  if (writer.audio !== undefined) {
    requireImage(windowsAudio && writer.audio,'runner audio pin')
    storageImages.push({path:audio,handle:writer.audio,digest:windowsAudio.digest})
  }
  const shared = new Map([[reader,[writer.reader,windowsView.verifier.digest]],
    [files,[writer.files,windowsView.files.digest]]])
  for (const {path,handle,digest} of storageImages) shared.set(path,[handle,digest])
  checkModules(shared)
  requireImage(!shared.size,'runner images')
}

// The menu runs in a new JS isolate in the already verified controller.
// A subsequent worker may also encounter the previous pinned audio image.
if (menu) {
  requireImage(menuPins instanceof BigUint64Array && menuPins.length === 5,'controller pins')
  const previous = Atomics.load(menuPins,3)
  const shared = new Map([[reader,[menuPins[0],windowsView.verifier.digest]],
    [library,[menuPins[1],windowsView.opentui]], [files,[menuPins[2],windowsView.files.digest]],
    [audio,[previous,windowsAudio.digest]]])
  if (windowsView.gamepad) shared.set(gamepad,[menuPins[4],windowsView.gamepad.digest])
  checkModules(shared)
  requireImage([reader,library,files].every(path => pinned.has(path)) &&
    (windowsView.gamepad ? pinned.get(gamepad) === menuPins[4] : !menuPins[4]) &&
    (!previous || pinned.get(audio) === previous),'controller images')
}

const security = join(system,'advapi32.dll')
preload(security)
const {functions:acl} = dlopen(security,{
  GetKernelObjectSecurity:fn(u32,ptr,u32,buf,u32,buf),
  GetTokenInformation:fn(u32,ptr,u32,buf,u32,buf),
  EqualSid:fn(u32,ptr,ptr)
})
const token = Buffer.alloc(256)
// GetCurrentProcessToken() is the Windows pseudo-handle (HANDLE)-4.
requireImage(acl.GetTokenInformation(0xfffffffffffffffcn,1,token,token.length,length),'process owner')
function privateOwner(handle, stage) {
  const sd = Buffer.alloc(65536)
  requireImage(acl.GetKernelObjectSecurity(handle,5,sd,sd.length,length),'security descriptor')
  const control = sd.readUInt16LE(2), owner = sd.readUInt32LE(4), dacl = sd.readUInt32LE(16)
  const ace = dacl+8, user = token.readBigUInt64LE(), base = getRawPointer(sd)
  // Self-relative owner and DACL, exactly one effective full-control allow
  // for the current user. Children may inherit from the protected stage.
  requireImage((control & 0x8004) === 0x8004 && (!stage || control & 0x1000) && owner && dacl &&
    sd.readUInt16LE(dacl+4) === 1 && sd[ace] === 0 && !(sd[ace+1] & 8) &&
    sd.readUInt32LE(ace+4) === 0x1f01ff && acl.EqualSid(user,base+BigInt(owner)) &&
    acl.EqualSid(user,base+BigInt(ace+8)), 'private owner')
}

// Keep these non-inheritable handles open for the process lifetime. No
// directory shares delete access and no image shares write or delete access.
function pinFile(path, directory, privatePath) {
  const access = directory ? 0x80 | (privatePath ? 0x20000 : 0) : 0x80000000
  const handle = k.CreateFileW(wide(path),access,directory ? 3 : 1,nullHandle,3,0x02200000,nullHandle)
  const info = Buffer.alloc(52)
  requireImage(k.GetFileInformationByHandle(handle,info) &&
    (info.readUInt32LE() & 0x410) === (directory ? 0x10 : 0) &&
    readPath((out,size) => k.GetFinalPathNameByHandleW(handle,out,size,0)) === '\\\\?\\'+path,'file identity')
  if (privatePath) privateOwner(handle,path === root)
  if (directory) return
  const size = info.readUInt32LE(36)
  requireImage(!info.readUInt32LE(32) && size && size <= 256*1024*1024 && info.readUInt32LE(40) === 1,
    'single private file')
  const bytes = Buffer.alloc(size)
  requireImage(k.ReadFile(handle,bytes,size,length,nullHandle) && length.readUInt32LE() === size,'file read')
  return bytes
}
const drive = wide(root.slice(0,3)), fsName = Buffer.alloc(64)
requireImage(k.GetDriveTypeW(drive) === 3 &&
  k.GetVolumeInformationW(drive,0n,0,0n,0n,0n,fsName,32) && fsName.toString('utf16le',0,10) === 'NTFS\0',
  'fixed NTFS')
let parent = root.slice(0,3)
for (const name of root.slice(3).split('\\')) {
  parent = join(parent,name)
  pinFile(parent,true,parent === root)
}
function image(path,digest) {
  pinFile(dirname(path),true,true)
  const bytes = pinFile(path,false,true)
  requireImage(checksum(bytes) === digest,'registered digest')
  return bytes
}

requireImage(checksum(pinFile(process.execPath,false,true)) === windowsView.node,'private Node')
checkImageReader(image(reader,windowsView.verifier.digest))
if (storage) for (const {path,digest} of storageImages) image(path,digest)
if (menu) {
  image(library,windowsView.opentui)
  image(files,windowsView.files.digest)
  if (windowsView.gamepad) image(gamepad,windowsView.gamepad.digest)
  if (pinned.has(audio)) image(audio,windowsAudio.digest)
}
preload(reader)
const {functions:inspect} = dlopen(reader,{
  tames_images_abi:fn('int32'), tames_image_imports:fn('int32',buf,u32,buf,u32)
})
requireImage(inspect.tames_images_abi() === windowsView.verifier.abi,'verifier ABI')
const names = Buffer.alloc(8192)
if (restricted) {
  const data = image(restriction,windowsView.restriction.digest)
  checkWindowsImports(names,inspect.tames_image_imports(data,data.length,names,names.length),data)
  for (const name of ['kernel32.dll','ntdll.dll']) preload(join(system,name))
  preload(restriction)
  const {functions:guard} = dlopen(restriction,{
    tames_restrict_abi:fn('int32'),tames_restrict:fn('int32','int32')
  })
  checkModules()
  requireImage(guard.tames_restrict_abi() === windowsView.restriction.abi &&
    guard.tames_restrict(restricted === 'probe' ? 1 : 0) === 1,'child restriction')
}

if (view || controller) {
  const bytes = image(library,windowsView.opentui)
  checkViewImports(names,inspect.tames_image_imports(bytes,bytes.length,names,names.length))

  // Preload the concrete system modules, including the CRT API set host.
  // No delayed dependency can fall through to the working directory.
  for (const name of ['bcrypt.dll','kernel32.dll','ntdll.dll','user32.dll','ucrtbase.dll'])
    preload(join(system,name))
  preload(library)
  requireImage(fileURLToPath(import.meta.resolve('@opentui/core')) ===
    join(root,'node_modules/@opentui/core/index.node.js'),'OpenTUI package')
  delete process.env.OTUI_ASSET_ROOT
  process.env.OPENTUI_LIB_PATH = library
  try {
    const {measureEditText} = await import('@opentui/core')
    requireImage(measureEditText('Tames',{widthMethod:'unicode'}) === 5,'OpenTUI interface')
    checkModules()
  } finally { delete process.env.OPENTUI_LIB_PATH }
}

let padBinding
export function verifiedGamepad() {
  requireImage(controller,'gamepad role')
  return padBinding?.functions
}

if (controller || runner || storage) {
  const data = image(files,windowsView.files.digest)
  checkFileImports(names,inspect.tames_image_imports(data,data.length,names,names.length))
  if (runner) for (const name of ['kernel32.dll','ntdll.dll']) preload(join(system,name))
  preload(files)
}
if (controller || storage) {
  const binding = dlopen(files,{
    tames_files_abi:fn(u32),
    tames_file_open:fn(u32,buf,u32,u32,buf),
    tames_file_check:fn(u32,ptr,u32),
    tames_file_read:fn(u32,ptr,'uint64',buf,u32),
    tames_file_append:fn(u32,ptr,buf,u32),
    tames_lock_mark:fn(u32,ptr,buf,u32),
    tames_file_publish:fn(u32,ptr,ptr),
    tames_file_close:fn('void',ptr)
  })
  requireImage(binding.functions.tames_files_abi() === windowsView.files.abi,'file service ABI')
  checkModules()
  const {installFileService} = await import('./windows-files.mjs')
  installFileService(binding)
}

if (controller) {
  // Pin before starting any menu worker. Only the controller binds the API,
  // and no device is sampled until this pane supplies positive focus.
  if (windowsView.gamepad) {
    const bytes = image(gamepad,windowsView.gamepad.digest)
    checkGamepadImage(names,inspect.tames_image_imports(bytes,bytes.length,names,names.length),bytes)
    for (const name of gamepadImports) {
      const path = join(system,name)
      if (!pinned.has(path)) preload(path)
    }
    preload(gamepad)
    padBinding = dlopen(gamepad,{
      tames_gamepad_abi:fn(u32),
      tames_gamepad_sample:fn(u32,u32,buf),
      tames_gamepad_close:fn('void')
    })
    checkModules()
    requireImage(padBinding.functions.tames_gamepad_abi() === windowsView.gamepad.abi,'gamepad ABI')
    Object.freeze(padBinding.functions)
  }
  if (windowsAudio) {
    // Worker isolates inherit the controller's pinned handles. A replacement
    // must also see the exact audio module pinned by its predecessor.
    const handles = new BigUint64Array(new SharedArrayBuffer(40))
    handles.set([pinned.get(reader),pinned.get(library),pinned.get(files)])
    if (windowsView.gamepad) handles[4] = pinned.get(gamepad)
    setEnvironmentData('tames.audio',handles)
  }
}

// Probes and runners never initialize OpenTUI or the controller file service.
let audioReady = false
export function checkedAudio() {
  requireImage(audioOwner && (!runner || prepared),'audio role')
  if (!audioReady) {
    const data = image(audio,windowsAudio.digest)
    checkAudioImports(names,inspect.tames_image_imports(data,data.length,names,names.length),data)
    for (const name of ['kernel32.dll','ucrtbase.dll','ole32.dll']) preload(join(system,name))
    preload(audio)
    checkModules()
    if (menu) {
      const previous = Atomics.compareExchange(menuPins,3,0n,pinned.get(audio))
      requireImage(!previous || previous === pinned.get(audio),'shared audio handle')
    }
    if (runner) setEnvironmentData('tames.storage',{...getEnvironmentData('tames.storage'),audio:pinned.get(audio)})
    audioReady = true
  } else checkModules()
  return audio
}

// Exact normal imports of the inspected UCRT64 images. No delay loads.
const coreImports = new Map([
  ['bridge.dll',['kernel32.dll','ole32.dll','shell32.dll','shlwapi.dll',
    ...['convert','filesystem','heap','locale','math','private','runtime','stdio','string','time','utility']
      .map(name => 'api-ms-win-crt-'+name+'-l1-1-0.dll')]],
  ['libretro-host.dll',['kernel32.dll',
    ...['private','runtime','stdio','string'].map(name => 'api-ms-win-crt-'+name+'-l1-1-0.dll')]],
  ['fceumm.dll',['kernel32.dll',
    ...['convert','environment','filesystem','heap','locale','math','private','runtime','stdio','string','time','utility']
      .map(name => 'api-ms-win-crt-'+name+'-l1-1-0.dll')]]
])
let prepared
export function prepareWindowsCore(descriptor, role) {
  requireImage((restricted || runner) && role === (restricted || runner) &&
    windowsRole(descriptor,role) === role,'core role')
  if (!prepared) {
    const {images} = windowsCores[descriptor.system]
    const dependencies = new Set()
    const paths = windowsImages[descriptor.system].map(name => {
      const path = join(root,'images',name)
      const data = image(path,images[name])
      const expected = coreImports.get(name)
      requireImage(expected,'core import policy')
      checkWindowsImports(names,inspect.tames_image_imports(data,data.length,names,names.length),data,expected)
      for (const dependency of expected)
        dependencies.add(dependency.startsWith('api-ms-win-crt-') ? 'ucrtbase.dll' : dependency)
      return path
    })
    // Validate the entire group before loading either the host or its core.
    for (const name of dependencies) preload(join(system,name))
    for (const path of paths) preload(path)
    if (runner) setEnvironmentData('tames.storage',{session:process.argv[3],system:descriptor.system,
      reader:pinned.get(reader),files:pinned.get(files),images:paths.map(path => pinned.get(path))})
    prepared = descriptor
  }
  requireImage(prepared === descriptor,'core identity')
  checkModules()
  return true
}
