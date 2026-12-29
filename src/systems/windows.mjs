// Side-effect only. This module neither accepts a path nor exposes a loader.
import {dlopen, getRawPointer} from 'node:ffi'
import {basename, dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {isMainThread} from 'node:worker_threads'
import {checksum} from '../contracts/records.mjs'
import {windowsView} from './registry.mjs'
import {checkFileImports, checkImageReader, checkViewImports} from './adapter.mjs'

function requireImage(ok, step) {
  if (!ok) throw Error('Windows native check failed at ' + step + '.')
}

const root = join(import.meta.dirname,'../..')
const view = process.argv[1] === join(root,'src/terminal/view/view.mjs') && process.argv.length === 2 &&
  process.connected && process.channel && process.send
const controller = process.argv[1] === join(root,'terminal.mjs') &&
  !process.send && !process.channel && !process.connected
requireImage(windowsView && isMainThread && !process.permission && (view || controller) &&
  process.execPath === join(root,'node.exe') && /^[A-Z]:\\/i.test(root) &&
  process.execArgv.length === 2 && process.execArgv[0] === '--experimental-ffi' &&
  process.execArgv[1] === '--no-global-search-paths' &&
  !process.env.NODE_OPTIONS && !process.env.NODE_PATH, 'private entry')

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
if (controller) {
  // Null selects the immediate job. Require the launcher's kill-on-close limit.
  const limits = Buffer.alloc(144)
  requireImage(k.QueryInformationJobObject(nullHandle,9,limits,limits.length,nullHandle) &&
    (limits.readUInt32LE(16) & 0x2000), 'controller job')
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
const pinned = new Map()
function checkModules() {
  const modules = Buffer.alloc(8192), used = Buffer.alloc(4)
  requireImage(k.K32EnumProcessModules(current,modules,modules.length,used) &&
    used.readUInt32LE() && used.readUInt32LE() <= modules.length,'module inventory')
  for (let i=0; i<used.readUInt32LE(); i+=8) {
    const handle = modules.readBigUInt64LE(i), path = modulePath(handle)
    if (path === process.execPath || pinned.get(path) === handle) continue
    requireImage(same(dirname(path),system) && !['images.dll','opentui.dll','files.dll'].includes(basename(path).toLowerCase()),
      'loaded module')
  }
}

function preload(path) {
  checkModules()
  const handle = k.LoadLibraryExW(wide(path),nullHandle,systemOnly)
  const result = Buffer.alloc(8)
  // GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_PIN
  requireImage(handle && same(modulePath(handle),path) && k.GetModuleHandleExW(5,handle,result) &&
    result.readBigUInt64LE() === handle,'module pin')
  pinned.set(path,handle)
}

const security = join(system,'advapi32.dll')
preload(security)
const {functions:acl} = dlopen(security,{
  GetKernelObjectSecurity:fn(u32,ptr,u32,buf,u32,buf),
  GetTokenInformation:fn(u32,ptr,u32,buf,u32,buf),
  EqualSid:fn(u32,ptr,ptr)
})
const token = Buffer.alloc(256), length = Buffer.alloc(4)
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
const reader = join(root,'images/images.dll'), library = join(root,'inputs/opentui.dll')
checkImageReader(image(reader,windowsView.verifier.digest))
const bytes = image(library,windowsView.opentui)
preload(reader)
const {functions:inspect} = dlopen(reader,{
  tames_images_abi:fn('int32'), tames_image_imports:fn('int32',buf,u32,buf,u32)
})
requireImage(inspect.tames_images_abi() === windowsView.verifier.abi,'verifier ABI')
const names = Buffer.alloc(8192)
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

if (controller) {
  const files = join(root,'images/files.dll')
  const data = image(files,windowsView.files.digest)
  checkFileImports(names,inspect.tames_image_imports(data,data.length,names,names.length))
  // The three required system dependencies are already pinned above.
  preload(files)
  const binding = dlopen(files,{
    tames_files_abi:fn(u32),
    tames_file_open:fn(u32,buf,u32,u32,buf),
    tames_file_check:fn(u32,ptr,u32),
    tames_file_read:fn(u32,ptr,'uint64',buf,u32),
    tames_file_append:fn(u32,ptr,buf,u32),
    tames_file_close:fn('void',ptr)
  })
  requireImage(binding.functions.tames_files_abi() === windowsView.files.abi,'file service ABI')
  checkModules()
  const {installFileService} = await import('./windows-files.mjs')
  installFileService(binding)
}
