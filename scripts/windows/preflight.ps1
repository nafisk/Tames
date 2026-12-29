#requires -Version 5.1
<#
Run from a trusted LF checkout with the locked node_modules already present.
Supply absolute local paths. Packages holds the original .tgz files named by
package-lock.json. MgbaTar and FceummTar are unprefixed git archive --format=tar.
Core common skips both archives. Select gba or nes to qualify one independently.

Recipe is an independently reviewed UTF-8 JSON file. Supply its approved SHA256
separately. Keys node, npm, gcc, ld, ar, mingw32-make and cmake each contain
{ "version": "...", "sha256": "..." }. Use numeric Node and npm versions and
the exact first --version line for each UCRT64 executable. Hash the executable
bytes, except for npm where the hash is scripts/inputs.mjs inputDigest over
all files under node_modules/npm beside node.exe, keyed by slash-relative path.
No pin is inferred from the tools being tested. Keep the JSON output as evidence.
#>
[CmdletBinding()]
param(
    [ValidateSet('common', 'gba', 'nes', 'all')][string]$Core = 'all',
    [string]$NodeExe, [string]$UcrtBin, [string]$Packages,
    [string]$MgbaTar, [string]$FceummTar,
    [string]$Recipe, [string]$RecipeSha256
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Get-LocalInput([string]$Name, [string]$Path) {
    if ($Path -notmatch '^[A-Za-z]:[\\/][^:]*$') { throw "Supply an absolute local path for $Name." }
    $full = [System.IO.Path]::GetFullPath($Path)
    $drive = [System.IO.DriveInfo]::new($full.Substring(0, 3))
    if ($drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -ne 'NTFS') { throw "$Name requires local NTFS." }
    $part = $drive.Name
    foreach ($namePart in $full.Substring(3).Split('\')) {
        if (-not $namePart) { continue }
        $part = [System.IO.Path]::Combine($part, $namePart)
        if (-not (Test-Path -LiteralPath $part)) { throw "Missing $Name." }
        if ([System.IO.File]::GetAttributes($part) -band [System.IO.FileAttributes]::ReparsePoint) {
            throw "$Name must not traverse a reparse point."
        }
    }
    return $full
}

$os = Get-CimInstance -ClassName Win32_OperatingSystem
$cpu = Get-CimInstance -ClassName Win32_Processor | Select-Object -First 1
if ($os.ProductType -ne 1 -or [int]$os.BuildNumber -lt 22000 -or $cpu.Architecture -ne 9 -or
    -not [Environment]::Is64BitProcess) { throw 'Use native x64 PowerShell on Windows 11 x64.' }
$terminal = Get-AppxPackage -Name Microsoft.WindowsTerminal | Select-Object -First 1
if (-not $terminal -or [version]$terminal.Version -lt [version]'1.25') {
    throw 'Windows Terminal 1.25 or later is required.'
}
$root = Get-LocalInput 'checkout' (Join-Path $PSScriptRoot '..\..')
$NodeExe = Get-LocalInput 'Node 26.13.0 (-NodeExe)' $NodeExe
$Recipe = Get-LocalInput 'approved tool recipe (-Recipe)' $Recipe
if ($RecipeSha256 -notmatch '^[0-9a-f]{64}$' -or
    (Get-FileHash -LiteralPath $Recipe -Algorithm SHA256).Hash -ne $RecipeSha256) {
    throw 'Missing or mismatched approved -RecipeSha256.'
}
$pins = Get-Content -LiteralPath $Recipe -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not $pins.node -or $pins.node.version -cne '26.13.0' -or
    (Get-FileHash -LiteralPath $NodeExe -Algorithm SHA256).Hash -ne $pins.node.sha256) {
    throw 'Expected the approved Node 26.13.0 x64 executable and SHA256.'
}

# Use a fresh process with no inherited loader, npm, compiler or OpenTUI overrides.
$start = [System.Diagnostics.ProcessStartInfo]::new()
$start.FileName = $NodeExe
$start.Arguments = '--experimental-ffi --no-global-search-paths --input-type=module -'
$start.WorkingDirectory = $root
$start.UseShellExecute = $false
$start.RedirectStandardInput = $true
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$envMap = $start.EnvironmentVariables
$envMap.Clear()
$envMap['SystemRoot'] = [System.IO.Path]::GetDirectoryName([Environment]::SystemDirectory)
$envMap['HOME'] = $root
$envMap['PATH'] = [Environment]::SystemDirectory
$envMap['Core'] = $Core.ToLowerInvariant()
$envMap['Recipe'] = $Recipe
$envMap['RecipeSha256'] = $RecipeSha256.ToLowerInvariant()
$envMap['UcrtBin'] = Get-LocalInput 'MSYS2 UCRT64 bin (-UcrtBin)' $UcrtBin
if ($envMap['UcrtBin'].Contains(';')) { throw 'Use one UCRT64 bin path without semicolons.' }
$envMap['Packages'] = Get-LocalInput 'locked npm archives (-Packages)' $Packages
$envMap['WindowsBuild'] = $os.BuildNumber
$envMap['TerminalVersion'] = [string]$terminal.Version
foreach ($entry in @(@('gba', 'MgbaTar', $MgbaTar), @('nes', 'FceummTar', $FceummTar))) {
    if ($Core -in @('all', $entry[0])) {
        try { $envMap[$entry[1]] = Get-LocalInput $entry[1] $entry[2] }
        catch { $envMap[$entry[1] + 'Error'] = $_.Exception.Message }
    }
}

$check = @'
import {execFileSync} from 'node:child_process'
import {hash} from 'node:crypto'
import {lstatSync, readFileSync, readdirSync} from 'node:fs'
import {createRequire} from 'node:module'
import {basename, dirname, join, resolve} from 'node:path'
import {inputDigest} from './scripts/inputs.mjs'

const env = process.env
const requirePin = (ok, name) => { if (!ok) throw Error('Missing or mismatched ' + name) }
const sha = bytes => hash('sha256', bytes)
function read(path) {
  requirePin(lstatSync(path, {throwIfNoEntry:false})?.isFile(), basename(path))
  return readFileSync(path)
}
const json = path => JSON.parse(read(path))
function files(dir, prefix = '', result = Object.create(null)) {
  requirePin(lstatSync(dir, {throwIfNoEntry:false})?.isDirectory(), basename(dir))
  for (const entry of readdirSync(dir, {withFileTypes:true})) {
    const path = join(dir, entry.name), key = prefix + entry.name
    if (entry.isDirectory()) files(path, key + '/', result)
    else result[key] = read(path)
  }
  return result
}
const recipe = read(env.Recipe)
requirePin(sha(recipe) === env.RecipeSha256, 'tool recipe SHA256')
const pins = JSON.parse(recipe.toString().replace(/^\uFEFF/, ''))
function pin(name, digest, version) {
  const expected = pins[name]
  requirePin(expected?.sha256?.toLowerCase() === digest, name + ' SHA256')
  const actual = version()
  requirePin(expected.version === actual, name + ' version (found ' + actual + ')')
  return {version:actual, sha256:digest}
}
const tools = {}
function run(exe, ...args) {
  const path = exe === process.execPath ? env.PATH : env.UcrtBin + ';' + env.PATH
  return execFileSync(exe, args, {input:'', encoding:'utf8', timeout:15000, windowsHide:true,
    env:{...env, PATH:path}}).trim()
}
function tool(name) {
  const exe = join(env.UcrtBin, name + '.exe')
  tools[name] = pin(name, sha(read(exe)), () => run(exe, '--version').split(/\r?\n/)[0])
}

requirePin(process.platform === 'win32' && process.arch === 'x64', 'native Windows x64 Node')
const pkg = json('package.json'), lock = read('package-lock.json')
const packages = JSON.parse(lock).packages
requirePin(sha(lock) === 'a14b6832892919bec0ed7b2ef22de3f8ed036eb518a5ee7662fbbbd654ba9731',
  'package-lock.json (use a clean LF checkout)')
requirePin([process.versions.node, read('.node-version').toString().trim(), pkg.engines.node,
  packages[''].engines.node].every(v => v === '26.13.0'), 'Node 26.13.0')
tools.node = pin('node', sha(read(process.execPath)), () => process.versions.node)
const npm = join(dirname(process.execPath), 'node_modules', 'npm')
requirePin(pkg.packageManager === 'npm@11.20.0' && json(join(npm, 'package.json')).version === '11.20.0',
  'bundled npm 11.20.0')
tools.npm = pin('npm', inputDigest(files(npm)), () =>
  run(process.execPath, join(npm, 'bin/npm-cli.js'), '--offline', '--no-update-notifier', '--version'))
requirePin(tools.npm.version === '11.20.0', 'npm 11.20.0')
const tar = createRequire(import.meta.url)(join(npm, 'node_modules/tar'))

// Compare installed bytes to the actual locked archives before importing any package.
function entries(bytes, visit) {
  tar.t({sync:true, strict:true, onReadEntry(entry) {
    if (entry.type !== 'File') return
    const parts = []
    entry.on('data', chunk => parts.push(chunk))
    entry.on('end', () => visit(entry.path, Buffer.concat(parts)))
  }}).end(bytes)
}
const core = '@opentui/core', native = core + '-win32-x64'
requirePin(pkg.dependencies[core] === '0.9.19' && packages['node_modules/' + native].version === '0.9.19',
  'OpenTUI 0.9.19 win32-x64')
const installed = files('node_modules')
delete installed['.package-lock.json']
for (const [key, record] of Object.entries(packages)) {
  if (!key || (record.os && !record.os.includes('win32')) || (record.cpu && !record.cpu.includes('x64'))) continue
  const bytes = read(join(env.Packages, basename(record.resolved)))
  requirePin('sha512-' + hash('sha512', bytes, 'base64') === record.integrity, key + ' archive integrity')
  entries(bytes, (path, data) => {
    const file = key + '/' + path.slice('package/'.length)
    const relative = file.slice('node_modules/'.length)
    requirePin(installed[relative]?.equals(data), file)
    delete installed[relative]
  })
}
const extra = Object.keys(installed).find(file => !file.startsWith('.bin/'))
requirePin(!extra, 'locked dependency tree (unexpected ' + extra + ')')

const dll = resolve('node_modules', native, 'opentui.dll')
const {dlopen} = await import('node:ffi')
const {functions} = dlopen(join(env.SystemRoot, 'System32/kernel32.dll'), {
  GetCurrentProcessId:{arguments:[], return:'uint32'},
  LoadLibraryExW:{arguments:['buffer','pointer','uint32'], return:'pointer'}
})
requirePin(functions.GetCurrentProcessId() === process.pid, 'Node FFI native call')
requirePin(functions.LoadLibraryExW(Buffer.from(dll + '\0', 'utf16le'), 0n, 0x800), 'OpenTUI x64 DLL')
requirePin((await import(native)).default === dll, 'OpenTUI native package path')
const {measureEditText} = await import(core)
requirePin(measureEditText('Tames', {widthMethod:'unicode'}) === 5, 'OpenTUI native text measurement')

for (const name of ['gcc', 'ar', 'ld', 'mingw32-make']) tool(name)
const gcc = join(env.UcrtBin, 'gcc.exe')
requirePin(run(gcc, '-dumpmachine') === 'x86_64-w64-mingw32' &&
  /^#define _UCRT\b/m.test(run(gcc, '-dM', '-E', '-include', '_mingw.h', '-x', 'c', '-')), 'MSYS2 UCRT64 gcc')
console.log(JSON.stringify({common:'verified', target:'win32-x64', windows:env.WindowsBuild, ntfs:true,
  terminal:env.TerminalVersion, recipe:sha(recipe), tools, lock:sha(lock), ffi:true, opentui:'0.9.19', dll:sha(read(dll))}))

function source(name, digest) {
  if (env[name + 'Error']) throw Error(env[name + 'Error'])
  const bytes = read(env[name])
  requirePin(sha(bytes) === digest, name + ' git archive SHA256')
  return bytes
}
async function gba() {
  tool('cmake')
  const {verifyCandidateInputs} = await import('./scripts/inputs.mjs')
  const {candidateBuild, coreSettings, patchBattery, patchCandidateRestore} = await import('./src/systems/mgba/compat.mjs')
  const revision = '0756cfb071bf1031b60777cfa02efa360a015c32'
  requirePin(candidateBuild.revision === revision, 'mGBA revision')
  const archive = source('MgbaTar', 'c6b8f76576ab68088df40fa139f3fc7724f5e46cfdd539c77846a4e01555c975')
  const patches = {}
  entries(archive, (path, bytes) => {
    if (path === 'src/gba/savedata.c') patches.battery = sha(patchBattery(bytes.toString()))
    if (path === 'src/platform/libretro/libretro.c') patches.restore = sha(patchCandidateRestore(bytes.toString()))
  })
  requirePin(patches.battery === coreSettings.batteryPatch && patches.restore === candidateBuild.patch, 'mGBA patches')
  const {'bridge-v4.c':bridge, 'frame.h':frame} = verifyCandidateInputs()
  return {revision, sha256:sha(archive), bridge:sha(bridge), frame:sha(frame), cmake:tools.cmake, patches, options:coreSettings}
}
async function nes() {
  const host = sha(read('native/libretro/host.c'))
  requirePin(host === '9b755c6e68b604f7b033a8f86b8e741bc9868a746435bad63bc971412a23b4e1', 'libretro host.c')
  const {nesBuild, fceumm} = await import('./src/systems/nes.mjs')
  const revision = '61d40c753596cea0895701c3a8d27c50714b21b3'
  requirePin(nesBuild.revision === revision && JSON.stringify(fceumm.options) === '{"fceumm_region":"NTSC"}',
    'FCEUmm NTSC revision and options')
  const archive = source('FceummTar', '79ff1d2274f2607a42b8dbcaeeebd7dcdb9261fef7b5bae6d48e9747c5326a26')
  let header
  entries(archive, (path, bytes) => {
    if (path === 'src/drivers/libretro/libretro-common/include/libretro.h') header = bytes
  })
  requirePin(header && sha(header) === 'a86ec650f65b49cb23ecbab97191d97be2be6d30f66a29d440cc2b89b54ac981',
    'FCEUmm libretro.h')
  return {revision, sha256:sha(archive), header:sha(header), host,
    patches:[], options:fceumm.options}
}
for (const [name, check] of Object.entries({gba, nes})) {
  if (env.Core !== 'all' && env.Core !== name) continue
  try { console.log(JSON.stringify({[name]:'verified', ...await check()})) }
  catch (error) { console.error(name + ' blocked: ' + error.message); process.exitCode = 1 }
}
'@
$child = [System.Diagnostics.Process]::Start($start)
try {
    $output = $child.StandardOutput.ReadToEndAsync()
    $errors = $child.StandardError.ReadToEndAsync()
    $child.StandardInput.WriteLine($check)
    $child.StandardInput.Close()
    if (-not $child.WaitForExit(90000)) {
        $child.Kill()
        throw 'Windows preflight timed out.'
    }
    if ($output.Result) { Write-Output ($output.Result.TrimEnd()) }
    if ($child.ExitCode -ne 0 -or -not $output.Result) { throw "Windows preflight failed. $($errors.Result)" }
} finally {
    $child.Dispose()
}
