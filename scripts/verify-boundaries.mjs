// Parse source without executing it. TypeScript is already pinned in the
// offline OpenTUI lockfile. This checker runs after npm ci, never in the app.
import ts from 'typescript'
import {readFileSync, readdirSync} from 'node:fs'
import {join, posix, resolve} from 'node:path'
import {isBuiltin} from 'node:module'

const root = resolve(import.meta.dirname,'..')
const audioLoader = 'src/systems/audio.mjs'
const loader = 'src/systems/mgba/load.mjs'
const retroLoader = 'src/systems/libretro.mjs'
const windowsLoader = 'src/systems/windows.mjs'
const fileBinding = 'src/systems/windows-files.mjs'
const view = 'src/terminal/view/view.mjs'
const windowsCallers = new Set([view,'src/app/app.mjs','src/data/player-worker.mjs',audioLoader,loader,retroLoader])
const nativeLoaders = new Set([loader,retroLoader,audioLoader,windowsLoader])
const stagedRunner = 'tests/fixtures/slot-launch.mjs'
const stagedTrial = 'tests/fixtures/compatibility-trial.mjs'
const children = new Set(['src/runtime/runner-entry.mjs','src/runtime/trial.mjs','src/app/probe.mjs'])
const callers = new Set([stagedRunner, stagedTrial, ...children])
const runnerCallers = new Set(['src/app/controller.mjs','tools/checks/measure.mjs'])
const forbidden = {
  ui:['app','terminal','runtime','data','systems'],
  runtime:['app','ui','terminal'],
  data:['app','runtime','ui','terminal'],
  systems:['app','runtime','ui','terminal','data']
}
const owner = file => file.startsWith('src/') ? file.split('/')[1] : ''
const builtin = name => name.replace(/^node:/,'')
const literal = node => node && ts.isStringLiteralLike(node) ? node.text : undefined
const store = file => /^src\/data\/(library|storage)\//.exec(file)?.[1]

function member(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (ts.isElementAccessExpression(node)) return literal(node.argumentExpression)
  return node.text
}

function dependencies(file, code, staticUI) {
  const tree = ts.createSourceFile(file,code,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS)
  const edges = []
  const fail = error => { throw Error(file + ' · ' + error) }
  if (tree.parseDiagnostics.length) fail('Cannot parse module')
  const roles = new Map([['Worker','worker'],['fork','fork']])
  // Collect aliases before walking calls, including destructuring within
  // lazy imports and local references to a namespace member.
  function aliases(node) {
    let source
    if (ts.isImportSpecifier(node) || ts.isBindingElement(node)) {
      source = node.propertyName ?? node.name
      if (ts.isComputedPropertyName(source)) source = source.expression
    } else if (ts.isVariableDeclaration(node)) source = node.initializer
    if (source && roles.has(member(source))) {
      if (!ts.isIdentifier(node.name)) fail('Unresolved process alias')
      roles.set(node.name.text,roles.get(member(source)))
    }
    ts.forEachChild(node,aliases)
  }
  aliases(tree)
  function add(spec,kind,call) {
    if (!spec) fail('Expected a literal ' + kind + ' target')
    if (isBuiltin(spec) || spec.startsWith('node:')) {
      if (owner(file) === 'contracts' && builtin(spec) !== 'crypto') fail('Impure contract')
      if (owner(file) === 'ui') fail('UI uses a process or file service')
      if (builtin(spec) === 'ffi' && !nativeLoaders.has(file)) fail('Native binding outside loader')
      return
    }
    if (['@opentui/core','@opentui/core/testing'].includes(spec)) {
      if (kind === 'static') staticUI.add(file)
      if (file === view && !edges.some(edge => edge.to === windowsLoader)) fail('OpenTUI before Windows check')
      return
    }
    spec = spec.replaceAll('\\','/')
    if (!/^\.{1,2}\//.test(spec) || !/\.m?js$/.test(spec)) fail('Unresolved module ' + spec)
    const to = posix.join(posix.dirname(file),spec)
    if (to.startsWith('../')) fail('Module outside source')
    if (to === windowsLoader && (!windowsCallers.has(file) || kind !== 'dynamic'))
      fail('Unauthorized Windows loader caller')
    if (to === fileBinding) {
      const expected = file === windowsLoader ? '{installFileService}' :
        file === 'src/systems/identity.mjs' ? '{verifiedWindowsFiles}' : null
      const declaration = call?.parent.parent
      if (!expected || kind !== 'dynamic' || call.arguments.length !== 1 ||
          !ts.isAwaitExpression(call.parent) || !ts.isVariableDeclaration(declaration) ||
          declaration.initializer !== call.parent || declaration.name.getText() !== expected)
        fail('Unauthorized Windows file binding')
    }
    if (to === view && (file !== 'src/app/view-channel.mjs' || kind !== 'fork'))
      fail('Unauthorized view caller')
    if (to === audioLoader && (![stagedRunner,'src/runtime/runner-entry.mjs','src/app/probe.mjs','src/app/menu-audio.mjs'].includes(file) || kind !== 'dynamic'))
      fail('Unauthorized sound loader caller')
    if (to === retroLoader && (!children.has(file) || kind !== 'dynamic')) fail('Unauthorized libretro loader caller')
    if (to === loader && (!callers.has(file) || kind !== 'dynamic')) fail('Unauthorized loader caller')
    if (to === 'src/runtime/runner-entry.mjs' && (!runnerCallers.has(file) ||
        (file === 'src/app/controller.mjs' && kind !== 'fork')))
      fail('Unauthorized runner entry caller')
    if (to === 'src/runtime/trial.mjs' && ['fork','worker'].includes(kind) &&
        (file !== 'src/app/controller.mjs' || kind !== 'fork')) fail('Unauthorized trial entry caller')
    if (to.startsWith('starters/')) fail('Unexpected starter dependency')
    if ((owner(file) || file === 'terminal.mjs') && !owner(to)) {
      fail('Product dependency outside src')
    }
    if (owner(file) === 'contracts' && owner(to) !== 'contracts') fail('Impure contract')
    edges.push({to,kind})
  }

  function processTarget(arg,kind) {
    if (kind === 'fork' && owner(file) === 'runtime') fail('Forbidden runtime fork')
    if (arg && ts.isCallExpression(arg) && arg.expression.getText() === 'fileURLToPath' &&
        arg.arguments.length === 1 && ts.isNewExpression(arg.arguments[0])) arg = arg.arguments[0]
    if (arg?.getText() === 'fileURLToPath(import.meta.url)' || arg?.getText() === 'new URL(import.meta.url)') {
      edges.push({to:file,kind})
      return
    }
    if (arg && ts.isNewExpression(arg) && arg.expression.getText() === 'URL' &&
        arg.arguments?.[1]?.getText() === 'import.meta.url') arg = arg.arguments[0]
    add(literal(arg),kind)
  }

  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier)
      add(literal(node.moduleSpecifier),'static')
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const callee = node.expression
      const name = member(callee)
      const arg = node.arguments?.[0]
      if (callee.kind === ts.SyntaxKind.ImportKeyword) add(literal(arg),'dynamic',node)
      if (name === 'require' || name === 'createRequire') fail('Expected direct ESM imports')
      if (roles.has(name)) processTarget(arg,roles.get(name))
      if (name === 'URL' && file === 'terminal.mjs' && literal(arg)?.endsWith('.mjs'))
        processTarget(node,'exec')
      if (file === audioLoader && name === 'dlopen' &&
          node.getText() !== 'dlopen(windows ? checkedAudio() : localAudio(dir), symbols)')
        fail('Unverified audio load')
      if (file === windowsLoader && name === 'dlopen' &&
          (callee.getText() !== 'dlopen' || !["'kernel32.dll'",'security','reader','files','restriction','gamepad'].includes(arg?.getText()) ||
           node.arguments.length !== 2 || !ts.isObjectLiteralExpression(node.arguments[1]))) fail('Unverified Windows load')
      if (file === windowsLoader && name === 'dlopen' && arg.getText() === 'files' &&
          node.arguments[1].properties.map(p => p.name?.text).join() !==
          'tames_files_abi,tames_file_open,tames_file_check,tames_file_read,tames_file_append,tames_lock_mark,tames_file_publish,tames_file_close')
        fail('Unexpected Windows file interface')
      if (file === windowsLoader && name === 'dlopen' && arg.getText() === 'restriction' &&
          node.arguments[1].properties.map(p => p.name?.text).join() !== 'tames_restrict_abi,tames_restrict')
        fail('Unexpected Windows restriction interface')
      if (file === windowsLoader && name === 'dlopen' && arg.getText() === 'gamepad' &&
          node.arguments[1].properties.map(p => p.name?.text).join() !==
          'tames_gamepad_abi,tames_gamepad_sample,tames_gamepad_close')
        fail('Unexpected Windows gamepad interface')
      if (file === windowsLoader && name === 'LoadLibraryExW' &&
          node.getText() !== 'k.LoadLibraryExW(wide(path),nullHandle,systemOnly)') fail('Unsafe Windows search')
      if ((file === loader || file === retroLoader) && name === 'dlopen' && (!arg || !ts.isCallExpression(arg) ||
          arg.expression.getText() !== (file === loader ? 'checkedBridge' : 'checkedHost'))) fail('Unverified native load')
      if (file === retroLoader && name === 'host_open' && (!arg || !ts.isCallExpression(arg) ||
          arg.expression.getText() !== 'cString' || !arg.arguments[0] || !ts.isCallExpression(arg.arguments[0]) ||
          arg.arguments[0].expression.getText() !== 'checkedCore')) fail('Unverified native core')
      // Only the fixed storage bindings are permitted outside the system loaders.
      if (file === 'src/data/files.mjs' && name === 'dlopen' &&
          callee.expression?.getText() === "process.getBuiltinModule('node:ffi')" &&
          arg?.getText() === "join(import.meta.dirname, '../../.native/storage.so')" &&
          node.arguments[1]?.properties?.map(p => p.name?.text).join() === 'tames_open,tames_rename') return
      if (file === 'src/data/files.mjs' && name === 'dlopen' &&
          callee.expression?.getText() === "process.getBuiltinModule('node:ffi')" &&
          literal(arg) === '/usr/lib/libSystem.B.dylib' &&
          node.arguments[1]?.properties?.length === 1 &&
          node.arguments[1].properties[0].name?.text === 'renamex_np') return
      if (name === 'getBuiltinModule' && (!literal(arg) || builtin(literal(arg)) === 'ffi'))
        fail('Unapproved native lookup')
    }
    if ((file === windowsLoader || file === audioLoader) && (ts.isIdentifier(node) || ts.isStringLiteralLike(node))) {
      if (node.text === 'node:ffi' && (!ts.isImportDeclaration(node.parent) ||
          node.parent.importClause?.getText() !== (file === audioLoader ? '{dlopen}' : '{dlopen, getRawPointer}'))) fail('Unexpected Windows binding')
      if (node.text === 'dlopen' && !ts.isImportSpecifier(node.parent) &&
          !(ts.isCallExpression(node.parent) && node.parent.expression === node)) fail('Indirect Windows load')
    }
    if (!nativeLoaders.has(file) && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) &&
        (node.text === 'dlopen' || node.text === 'node:ffi')) fail('Raw native load')
    ts.forEachChild(node,visit)
  }
  visit(tree)
  return edges
}

// These edges start a new process or worker on the same entry file. They
// are still traversed for layer checks but cannot form an ESM import cycle.
function reentry(from,{to,kind}) {
  if (from === to) return kind === 'worker' && [stagedRunner,'src/data/preview.mjs','src/app/menu-audio.mjs'].includes(from)
  return kind === 'fork' && to === 'src/app/app.mjs' &&
    ['src/app/recovery.mjs','src/app/reconcile.mjs'].includes(from)
}

export function verifyBoundaries(files) {
  const graph = new Map(), staticUI = new Set()
  for (const [path, code] of files) {
    const file = path.replaceAll('\\','/')
    if (graph.has(file)) throw Error('Duplicate module ' + file)
    graph.set(file,dependencies(file,code,staticUI))
  }
  const done = new Set(), stack = new Set()
  function visit(file) {
    if (stack.has(file)) throw Error('Dependency cycle through ' + file)
    if (done.has(file)) return
    if (!graph.has(file)) throw Error('Missing dependency ' + file)
    stack.add(file)
    for (const edge of graph.get(file)) if (!reentry(file,edge)) visit(edge.to)
    stack.delete(file)
    done.add(file)
  }
  for (const file of graph.keys()) visit(file)
  for (const entry of ['terminal.mjs',...windowsCallers,windowsLoader]) {
    if (!graph.has(entry)) continue
    const eager = new Set([entry])
    for (const file of eager) {
      if (staticUI.has(file)) throw Error('Static OpenTUI dependency before Windows check in ' + file)
      for (const {to,kind} of graph.get(file)) if (kind === 'static') eager.add(to)
    }
  }
  for (const start of graph.keys()) {
    const deny = forbidden[owner(start)]
    if (!deny) continue
    const seen = new Set([start])
    for (const file of seen) for (const {to} of graph.get(file)) {
      if (deny.includes(owner(to)) || (store(start) && store(to) && store(start) !== store(to)))
        throw Error('Forbidden dependency from ' + start + ' through ' + file + ' to ' + to)
      seen.add(to)
    }
  }
  return graph
}

export function checkProject() {
  const paths = ['terminal.mjs','tests/fixtures/audio-endurance.mjs','tests/fixtures/presentation.mjs',
    'tests/fixtures/cartridges.mjs',
    'tests/fixtures/handhelds.mjs','tests/fixtures/gb-clock.mjs','tests/fixtures/keypad.mjs','tests/fixtures/arm.mjs',
    'tests/fixtures/candidate-runner.mjs',stagedRunner,'tests/fixtures/candidate-trial.mjs',stagedTrial]
  for (const dir of ['src','scripts','tools']) {
    for (const file of readdirSync(join(root,dir),{recursive:true}))
      if (/\.m?js$/.test(file) && posix.join(dir,file) !== 'scripts/verify-boundaries.mjs') paths.push(join(dir,file))
  }
  const graph = verifyBoundaries(new Map(paths.map(file => [file,readFileSync(join(root,file),'utf8')])))
  const shell = readFileSync(join(root,'build-core.sh'),'utf8')
  if (!shell.includes('import {inspectStage} from "./src/app/probe.mjs"') ||
      /node:ffi|dlopen|inspectGbStage|systems\/libretro\.mjs|mgba\/(?:load|mgba)\.mjs|systems\/audio\.mjs/.test(shell)) throw Error('Build must use the staged probe')
  return graph
}

if (import.meta.main) console.log(checkProject().size,'modules checked')
