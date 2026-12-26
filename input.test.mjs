import {test} from 'node:test'
import assert from 'node:assert/strict'
import {terminalInput} from './terminal/input.mjs'
import {terminalProbes} from './terminal/probes.mjs'

function decode(chunks, options) {
  const events = []
  const input = terminalInput(event => events.push(event), options)
  for (const chunk of chunks) input.push(Buffer.from(chunk))
  input.flushEscape()
  input.reset()
  return events
}

test('every byte split preserves UTF-8, paste, focus, keys and probe responses', () => {
  const paste = 'é🎮 D \x1b[O\x1b[120;1:1u\r\x1b[?2u'
  const bytes = Buffer.from('é\x1b[200~' + paste + '\x1b[201~\x1b[O\x1b[I' +
    '\x1b[?3u\x1b[?1004;1$y\x1b[4;800;1200t\x1b[120;1:1u\x1b[120;1:2u\x1b[120;1:3u' +
    '\x1b[A\x1bOP\x1b[1;1:3A\x1b[6;7R\x1b_Gi=123;OK\x1b\\\x1b]11;rgb:abc\x07\x1bP1+r44\x1b\\\x1b')
  const events = decode([bytes])
  assert.deepEqual(events.filter(e => e.type === 'paste'), [{type: 'paste', text: paste}])
  assert.deepEqual(events.filter(e => e.type === 'focus').map(e => e.focused), [false, true])
  assert.equal(events.filter(e => e.type === 'reply').length, 7)
  assert.deepEqual(events.filter(e => e.type === 'key').map(e => [e.key.name, e.key.eventType]),
    [['é', 'press'], ['x', 'press'], ['x', 'repeat'], ['x', 'release'], ['up', 'press'],
      ['f1', 'press'], ['up', 'release'], ['escape', 'press']])
  for (let i = 0; i <= bytes.length; ++i)
    assert.deepEqual(decode([bytes.subarray(0, i), bytes.subarray(i)]), events)
  assert.deepEqual(decode([...bytes].map(byte => [byte])), events)
})

test('oversized pastes and terminal replies discard through their terminator without shortcuts', () => {
  const data = '\x1b[200~D '.repeat(5) + '\x1b[201~\x1b_G' + 'd'.repeat(10000) +
    '\x1b\\\x1b[<' + '0;3;3M\x1b[Mx D\x1b[?1;2cX'
  const events = decode([data], {maxPaste: 4})
  assert.deepEqual(events.map(e => e.type), ['reply', 'key'])
  assert.equal(events[1].key.name, 'x')
  assert.deepEqual(decode(['\x1b[200~D \x1b[?3u']), [])
})

test('a lone Escape resolves once and reset cancels the outstanding key', t => {
  t.mock.timers.enable({apis: ['setTimeout']})
  const events = []
  const input = terminalInput(e => events.push(e))
  input.push(Buffer.from('\x1b'))
  t.mock.timers.tick(34)
  assert.equal(events.length, 0)
  t.mock.timers.tick(1)
  assert.equal(events[0].key.name, 'escape')
  input.push(Buffer.from('\x1b'))
  input.reset()
  t.mock.timers.tick(100)
  assert.equal(events.length, 1)
})

for (const mask of [0, 1, 2, 3, 11]) {
  test('keyboard mask ' + mask + ' uses only event bit 2 and one push per session', () => {
    const probes = terminalProbes()
    const command = probes.begin(10).toString()
    assert.equal(command, '\x1b[>11u\x1b[?u\x1b[?1004$p\x1b[14t')
    assert.throws(() => probes.begin(20))
    assert.equal(probes.result(20).source, 'legacy')
    const bytes = Buffer.from('\x1b[?' + mask + 'u\x1b[?1004;1$y\x1b[4;720;1200t')
    for (const {type, raw} of decode([...bytes].map(byte => [byte]))) {
      assert.equal(type, 'reply')
      probes.observe(raw, 25)
    }
    const result = probes.result(40)
    assert.deepEqual(result.pixels, {width: 1200, height: 720})
    assert.equal(result.focus, 'supported')
    assert.equal(result.source, (mask & 2) ? 'kitty' : 'legacy')
    assert.equal(result.releases, (mask & 2) ? 'supported' : 'unsupported')
    assert.deepEqual(result.pending, [])
    assert.equal(probes.begin(80).toString().includes('>11u'), false)
    assert.equal(probes.result(81).source, 'legacy')
    assert.equal(probes.shutdown().toString(), '\x1b[<u')
    assert.equal(probes.shutdown().length, 0)
    assert.deepEqual(probes.result(82).pending, [])
  })
}

test('late or invalid measurements cannot promote unsupported keyboard or geometry', () => {
  const probes = terminalProbes({keyboard: 10, focus: 20, pixels: 30})
  probes.begin(0)
  probes.observe('\x1b[?65539u', 2)
  probes.observe('\x1b[?3u', 10)
  assert.deepEqual(probes.result(10).pending, ['focus', 'pixels'])
  probes.observe('\x1b[?1004;2$y', 11)
  probes.observe('\x1b[?1004;1$y', 12)
  probes.observe('\x1b[4;1;0t', 24)
  assert.deepEqual(probes.result(25).pending, ['pixels'])
  probes.observe('\x1b[4;1;1t', 31)
  assert.deepEqual(probes.result(31), {pending: [], releases: 'untested', pixels: 'untested',
    source: 'legacy', focus: 'unsupported'})
  probes.begin(40)
  assert.deepEqual(probes.result(60).pending, ['pixels'])
  probes.observe('\x1b[4;20;80t', 61)
  assert.equal(probes.result(62).focus, 'untested')
  assert.equal(probes.result(62).pixels.width, 80)
  probes.shutdown()
})

test('truncated replies expire after inactivity without replay or swallowing detach and focus', t => {
  t.mock.timers.enable({apis: ['setTimeout']})
  const events = []
  const input = terminalInput(event => events.push(event))
  for (const prefix of ['\x1b]', '\x1bP', '\x1b_G', '\x1b[4;720;', '\x1bO', '\x1b[M']) {
    input.push(Buffer.from(prefix))
    t.mock.timers.tick(500)
    input.push(Buffer.from('q\x04\x1b[O\x1b'))
    t.mock.timers.tick(40)
    assert.deepEqual(events.map(e => e.key?.name ?? e.type), ['q', 'd', 'focus', 'escape'])
    assert.equal(events[1].key.ctrl, true)
    assert.equal(events[2].focused, false)
    events.length = 0
  }
  for (const part of ['\x1b]11;', 'rgb:', 'a/b/c', '\x07']) {
    input.push(Buffer.from(part))
    t.mock.timers.tick(200)
  }
  input.push(Buffer.from('\x1b[200~abc'))
  t.mock.timers.tick(4000)
  input.push(Buffer.from('D Q\x1b[201~'))
  assert.deepEqual(events, [{type: 'reply', raw: '\x1b]11;rgb:a/b/c\x07'}, {type: 'paste', text: 'abcD Q'}])
  input.reset()
})
