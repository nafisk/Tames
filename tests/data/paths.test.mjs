import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import {mkdirSync, statSync, symlinkSync, writeFileSync} from 'node:fs'
import {stat} from 'node:fs/promises'
import {syncBuiltinESMExports} from 'node:module'
import {join} from 'node:path'
import test from 'node:test'
import {parsePathPrompt} from '../../src/data/library/paths.mjs'
import {registry} from '../../src/systems/registry.mjs'
import {textField} from '../../src/ui/field.mjs'
import {storageFixture} from '../fixtures/storage.mjs'

const unsupported = {kind: 'error', message: 'Unsupported command. Use cd <folder>, ls, or enter a file path.'}
const missing = {kind: 'error', message: 'Path not found.'}
const extensions = [registry.profile('gba').extension, '.zip']

function browser(t) {
  const {root: home, dir: directory} = storageFixture(t)
  const parse = input => parsePathPrompt(input, {directory, home, extensions, stat})
  function folder(name) {
    const path = join(directory, name)
    mkdirSync(path)
    return {kind: 'cd', path}
  }
  function file(name) {
    const path = join(directory, name)
    writeFileSync(path, '')
    return {kind: 'path', path}
  }
  return {directory, home, parse, folder, file}
}

test('only unquoted whole words invoke cd or ls, with no flags or command splitting', async t => {
  const {directory, home, parse, folder, file} = browser(t)
  const cd = file('cd'), ls = file('ls')
  assert.deepEqual(await parse('  ls  '), {kind: 'ls', path: directory})
  assert.deepEqual(await parse('  cd  '), {kind: 'cd', path: home})
  assert.deepEqual(await parse('cd   '), {kind: 'cd', path: home})
  assert.deepEqual(await parse('"cd"'), cd)
  assert.deepEqual(await parse("'ls'"), ls)
  for (const name of ['cdrom', 'lsbox', 'cd..', '-I', 'A; ls', 'Images', 'cd\u00a0sub', 'ls\u00a0']) {
    const target = folder(name)
    assert.deepEqual(await parse(name), target, name)
    assert.deepEqual(await parse('cd   ' + name), target, 'cd ' + name)
  }
  const cdSub = folder('cd sub')
  for (const form of ['"cd sub"', "'cd sub'", 'cd\\ sub'])
    assert.deepEqual(await parse(form), cdSub, form)
  assert.deepEqual(await parse('./cd sub'), {kind: 'cd', path: directory + '/./cd sub'})
  for (const [name, form] of [['cd ', 'cd\\   '], ['ls ', 'ls\\   ']]) {
    const target = folder(name)
    assert.deepEqual(await parse(form), target, form)
    assert.deepEqual(await parse('"' + name + '"  '), target, name)
  }
  assert.deepEqual(await parse('cd -'), missing)
  assert.deepEqual(await parse('cd --'), missing)
  for (const flag of ['-', '--']) {
    const target = folder(flag)
    assert.deepEqual(await parse('cd ' + flag), target, flag)
  }
  const dash = file('--resume.gba')
  assert.deepEqual(await parse('--resume.gba'), dash)
  assert.deepEqual(await parse('cd --resume.gba'), missing)
  for (const input of ['ls Images', 'ls -la', 'ls; cd', 'cdrom2', 'CD Images', 'cd\u00a0Images', 'open .'])
    assert.deepEqual(await parse(input), unsupported, input)
  const openDot = folder('open .')
  assert.deepEqual(await parse('open .'), openDot)

  const named = browser(t)
  const cdDir = named.folder('cd'), lsDir = named.folder('ls')
  assert.deepEqual(await named.parse('cd'), {kind: 'cd', path: named.home})
  assert.deepEqual(await named.parse('ls'), {kind: 'ls', path: named.directory})
  assert.deepEqual(await named.parse('cd cd'), cdDir)
  assert.deepEqual(await named.parse('cd ls'), lsDir)
  assert.deepEqual(await named.parse('cd/'), {kind: 'cd', path: cdDir.path + '/'})
  assert.deepEqual(await named.parse('ls/'), {kind: 'cd', path: lsDir.path + '/'})
  assert.deepEqual(await named.parse('./cd'), {kind: 'cd', path: named.directory + '/./cd'})
  assert.deepEqual(await named.parse('./ls'), {kind: 'cd', path: named.directory + '/./ls'})
})

test('direct paths and cd share one quote removal and one pass over Finder escapes', async t => {
  const {parse, folder} = browser(t)
  const cases = [
    ['A & B', ["'A & B'", '"A & B"', 'A\\ \\&\\ B   ', '"A\\ \\&\\ B"']],
    ['  edge  ', ["'  edge  '  ", '\\ \\ edge\\ \\   ']],
    [' lead', ['\\ lead   ', '" lead"   ']],
    [' ', ['\\   ', '" "   ']],
    ['trail ', ['trail\\    ', '"trail "   ']],
    ['back\\', ['back\\\\   ', '"back\\\\"   ']],
    ['slash\\ ', ['slash\\\\\\   ']],
    ['one\\ space', ['one\\\\ space', 'one\\\\\\ space']],
    ['one\\\\ space', ['one\\\\\\\\ space']],
    ['A\\&B', ['A\\\\\\&B']],
    ['10^2', ['10\\^2']],
    ['keep\\q', ['keep\\q']],
    ['keep\\\u00a0', ['keep\\\u00a0']],
    ['"nested"', ['\'"nested"\'', '""nested""', '\\"nested\\"']],
    ["I'm (new)!", ["I\\'m\\ \\(new\\)\\!"]]
  ]
  for (const [name, forms] of cases) {
    const target = folder(name)
    for (const form of forms) {
      for (const prefix of ['', 'cd '])
        assert.deepEqual(await parse('  ' + prefix + form), target, prefix + form)
    }
  }
})

test('expand only the leading home component, navigate relatively and preserve path semantics', async t => {
  const {parse, home, directory, folder, file} = browser(t)
  const target = folder('Game Room')
  for (const input of ['~', 'cd ~', '"~"']) assert.deepEqual(await parse(input), {kind: 'cd', path: home})
  for (const input of ['~/', 'cd ~/', '"~/"']) assert.deepEqual(await parse(input), {kind: 'cd', path: home + '/'})
  for (const prefix of ['', 'cd ']) {
    assert.deepEqual(await parse(prefix + '"~/data/Game Room"'), target)
    assert.deepEqual(await parse(prefix + '~/data/Game\\ Room  '), target)
    assert.deepEqual(await parse(prefix + target.path + '  '), target)
  }
  for (const name of ['~other', 'a~b']) {
    const literal = folder(name)
    assert.deepEqual(await parse(name), literal)
  }
  folder('~')
  assert.deepEqual(await parse('./~'), {kind: 'cd', path: directory + '/./~'})
  assert.deepEqual(await parse('cd ./~'), {kind: 'cd', path: directory + '/./~'})

  const sub = folder('sub')
  mkdirSync(join(home, 'sibling'))
  for (const rel of ['.', './', '..', '../', './sub', '../sibling', 'sub/..']) {
    for (const prefix of ['', 'cd '])
      assert.deepEqual(await parse(prefix + rel), {kind: 'cd', path: directory + '/' + rel}, prefix + rel)
  }
  assert.deepEqual(await parse('sub/'), {kind: 'cd', path: sub.path + '/'})
  const plain = file('sub/plain.gba')
  assert.deepEqual(await parse('sub/plain.gba'), plain)
  assert.deepEqual(await parse('./sub/plain.gba'), {kind: 'path', path: directory + '/./sub/plain.gba'})
  assert.deepEqual(await parse('cd ./sub/plain.gba'), missing)
  assert.deepEqual(await parse('sub/plain.gba/'), missing)
  assert.deepEqual(await parse(directory + '/absent/../sub'), missing)

  // Preserve physical ".." across symlinks instead of collapsing lexically.
  const realParent = join(home, 'real')
  mkdirSync(join(realParent, 'child'), {recursive: true})
  mkdirSync(join(realParent, 'only-real'))
  symlinkSync(join(realParent, 'child'), join(directory, 'link'))
  assert.deepEqual(await parse('link/../only-real'), {kind: 'cd', path: directory + '/link/../only-real'})
  assert.deepEqual(await parse('cd link/../only-real'), {kind: 'cd', path: directory + '/link/../only-real'})

  const rootOptions = {directory: '/', home: '/', extensions, stat}
  assert.deepEqual(await parsePathPrompt('ls', rootOptions), {kind: 'ls', path: '/'})
  assert.deepEqual(await parsePathPrompt('~', rootOptions), {kind: 'cd', path: '/'})
  assert.deepEqual(await parsePathPrompt('~/', rootOptions), {kind: 'cd', path: '/'})
  assert.deepEqual(await parsePathPrompt('/', rootOptions), {kind: 'cd', path: '/'})
  await assert.rejects(parsePathPrompt('ls', {directory: 'relative', home, extensions, stat}), TypeError)
  await assert.rejects(parsePathPrompt('ls', {directory, home: 'relative', extensions, stat}), TypeError)
})

test('distinguish missing paths from unsupported input using the selected extensions and metadata', async t => {
  const {directory, parse, folder, file} = browser(t)
  folder('sub')
  file('plain')
  for (const input of ['sub/missing', 'sub/missing.gba', 'absent/missing.GBA', 'missing.ZiP',
    'plain/', 'plain/child', directory + '/missing', '~/missing', './missing', '../missing',
    'cd missing', 'cd "missing name"', 'cd ' + 'x'.repeat(300), '/' + 'x'.repeat(300)])
    assert.deepEqual(await parse(input), missing, input)
  for (const input of ['missing', 'absent/', 'absent/missing', 'missing.gb', 'missing.gba.old',
    'open .', 'rm -rf /', 'x'.repeat(300)])
    assert.deepEqual(await parse(input), unsupported, input)
  const selected = {directory, home: directory, extensions: ['.DEMO'], stat}
  assert.deepEqual(await parsePathPrompt('missing.demo', selected), missing)
  assert.deepEqual(await parsePathPrompt('missing.DEMO', selected), missing)
  assert.deepEqual(await parsePathPrompt('missing.gba', selected), unsupported)
})

test('preserve non-ASCII names, quotes, Unicode equivalence and access failures', async t => {
  const {directory, home, parse, folder, file} = browser(t)
  const target = folder('Café')
  for (const spelling of ['café', 'Cafe\u0301']) {
    const path = join(directory, spelling)
    const present = statSync(path, {throwIfNoEntry: false})
    const calls = []
    const options = {directory, home, extensions, stat: value => {
      calls.push(value)
      return stat(value)
    }}
    assert.deepEqual(await parsePathPrompt(spelling + '/absent', options), present ? missing : unsupported)
    assert.deepEqual(calls, [path + '/absent', path])
    assert.deepEqual(await parsePathPrompt(spelling, options), present ? {kind: 'cd', path} : unsupported)
    assert.deepEqual(await parsePathPrompt('"' + spelling + '"', options), present ? {kind: 'cd', path} : unsupported)
    assert.deepEqual(await parsePathPrompt("cd '" + spelling + "'", options), present ? {kind: 'cd', path} : missing)
  }

  for (const name of ['\u201cCafé\u201d', '\u2018Café\u2019', '\u3000東京\u3000', 'Shot\u202f']) {
    const dir = folder(name)
    for (const form of [name, '  ' + name + '  ', '"' + name + '"', "'" + name + "'"]) {
      for (const prefix of ['', 'cd '])
        assert.deepEqual(await parse(prefix + form), dir, prefix + form)
    }
  }
  const smartFile = file('Café\u2019s.gba')
  assert.deepEqual(await parse('Café\u2019s.gba'), smartFile)
  assert.deepEqual(await parse('"Café\u2019s.gba"'), smartFile)
  assert.deepEqual(await parse('\u201cmissing.gba'), missing)
  assert.deepEqual(await parse('\u201cmissing'), unsupported)
  const mixed = folder('Café\'s "🎮"')
  for (const form of ['Café\'s "🎮"', 'Café\\\'s\\ \\"🎮\\"', '"Café\'s \\"🎮\\""', "'Café\\'s \"🎮\"'"]) {
    assert.deepEqual(await parse(form), mixed, form)
    assert.deepEqual(await parse('cd ' + form), mixed, 'cd ' + form)
  }

  symlinkSync('loop', join(directory, 'loop'))
  await assert.rejects(parse('loop'), {code: 'ELOOP'})
  const denied = Object.assign(Error('denied'), {code: 'EACCES'})
  await assert.rejects(parsePathPrompt(target.path, {directory, home, extensions, stat() { throw denied }}),
    error => error === denied)
})

test('reject control bytes, malformed text and unfinished quotes before any lookup', async () => {
  const options = {directory: '/browser', home: '/home', extensions, stat: () => assert.fail('lookup')}
  assert.deepEqual(await parsePathPrompt('ls', options), {kind: 'ls', path: '/browser'})
  for (const input of [null, '', '   ', "''", 'cd ""', '"unfinished', '"missing.gba', "cd 'wrong\"",
    '"trail\\"', "'trail\\'", '\0game.gba', 'cd\tfolder', 'ls\n', 'one\r\ntwo', 'one\rtwo',
    'one\vtwo', 'one\ftwo', '\x1b[31m', '\x7f', '\x85', '\x9b31m', '\u202e', '\u2066',
    'path\u2028', 'path\u2029', '\ud800.gba'])
    assert.deepEqual(await parsePathPrompt(input, options), unsupported, JSON.stringify(input))
})

test('pasted shell syntax is literal and rejected input stays editable without changing process state', async t => {
  const {parse, file, folder} = browser(t)
  const cwd = process.cwd()
  const forbidden = () => assert.fail('unexpected process operation')
  t.mock.method(process, 'chdir', forbidden)
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'])
    t.mock.method(childProcess, name, forbidden)
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })

  const field = textField()
  const paste = text => field.handle({type: 'paste', text})
  const name = '-$HOME $(pwd) `id` ; && | < > * ? [01] {a,b} ^.gba'
  const target = file(name)
  assert.equal(paste(name + '  '), true)
  assert.deepEqual(await parse(field.value), target)
  assert.equal(field.value, name + '  ')
  assert.equal(field.handle({type: 'ui', key: {name: 'u', ctrl: true}}), true)
  assert.equal(paste('open .'), true)
  assert.deepEqual(await parse(field.value), unsupported)
  assert.equal(paste('\x1bls'), false)
  assert.equal(paste('a\nb'), false)
  assert.equal(field.value, 'open .')
  field.handle({type: 'ui', key: {name: 'backspace'}})
  const edited = folder('open I')
  field.handle({type: 'ui', key: {name: 'I'}})
  assert.deepEqual(await parse(field.value), edited)
  assert.deepEqual(await parse('rm -rf /'), unsupported)
  assert.equal(process.cwd(), cwd)
})
