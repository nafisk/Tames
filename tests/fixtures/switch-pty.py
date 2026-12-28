#!/usr/bin/env python3
"""Three-profile acceptance only. Run from the candidate with both installed commands."""
import base64
import json
from pathlib import Path
import re
from runpy import run_path
import subprocess
import sys
import tempfile

from candidate import ROOT, command, environment, generation, record, _digest, _payload, _record

sys.path.insert(0, str(ROOT))
from tests.fixtures.raster import kitty

Matrix = run_path(str(ROOT / 'tests/fixtures/matrix-pty.py'))['Matrix']
TITLES = {'gba': 'Game Boy Advance', 'gbc': 'Game Boy Color', 'gb': 'Game Boy'}
SORTS = {'gba': 'Last played', 'gbc': 'A to Z', 'gb': 'Recently added'}
VOLUME = {'gba': 50, 'gbc': 70, 'gb': 40}
HELD = {'gba': 'm', 'gbc': 'x', 'gb': 'z'}


def node(env, script, *args, data=None):
    return subprocess.check_output(['node', '--input-type=module', '-e', script, *args],
                                   cwd=ROOT, env=env, input=data, timeout=15)


def require_candidate(env):
    node(env, """
        import assert from 'node:assert/strict'
        import {v2Registry} from './src/systems/registry.mjs'
        assert.deepEqual(v2Registry.ids, ['gba', 'gbc', 'gb'], 'Expected the three-handheld release recipe')
    """)


# At the device boundary only, use the installed library's SOUND_OFFLINE sink.
# Pull real stereo, leaving queued frames for mute, pause and detach to discard.
OFFLINE = r"""
import {appendFileSync} from 'node:fs'
const ffi = process.getBuiltinModule('node:ffi')
const open = ffi.dlopen
ffi.dlopen = (file, symbols) => {
  const handle = open(file, symbols)
  if (!symbols.sound_start && !symbols.sound_menu_start) return handle
  const f = handle.functions, pcm = Buffer.alloc(4 * f.sound_capacity())
  let stream
  return {...handle, functions: {...f,
    sound_menu_start: () => f.sound_menu_start(1),
    sound_configure: (_, ...args) => f.sound_configure(1, ...args),
    sound_start(_, hz, volume, speed) {
      if (stream || f.sound_depth()) throw Error('Unreleased audio queue')
      stream = {hz, volume, speed, played:0, stereo:false}
      return f.sound_start(1, hz, volume, speed)
    },
    sound_submit(bytes, size) {
      const result = f.sound_submit(bytes, size)
      const n = f.sound_depth() - 512
      if (n > 0) {
        const read = f.sound_read(pcm, n)
        stream.played += read
        for (let i = 0; i < read * 4 && !stream.stereo; i += 4) {
          const l = pcm.readInt16LE(i), r = pcm.readInt16LE(i+2)
          if (l && r && l !== r) stream.stereo = true
        }
      }
      return result
    },
    sound_close() {
      const queued = f.sound_depth(), drops = f.sound_drops()
      f.sound_close()
      if (f.sound_depth()) throw Error('Audio survived reset')
      if (stream) appendFileSync(process.env.HOME+'/audio.log',
        JSON.stringify({...stream, queued, drops}) + '\n')
      stream = undefined
    }
  }}
}
if ((await import('node:ffi')).dlopen !== ffi.dlopen) throw Error('Offline audio unavailable')
"""


def prepare(home, env):
    node(env, """
        import {writeFileSync} from 'node:fs'
        import {join} from 'node:path'
        import {handheld} from './tests/fixtures/handhelds.mjs'
        import {keypadRom} from './tests/fixtures/keypad.mjs'
        const dual = handheld({model:'dual', type:0x10, ramSize:3})
        for (const [id, rom] of [['gba', keypadRom({animate:true})], ['gbc', dual], ['gb', dual]])
          writeFileSync(join(process.env.HOME, id.toUpperCase()+'.'+id), rom, {flag:'wx'})
    """)
    keys = {s: s + '/' + _digest((home / (s.upper()+'.'+s)).read_bytes()) for s in TITLES}
    assert keys['gb'].split('/')[1] == keys['gbc'].split('/')[1]
    return keys


def launch(env, name, *args):
    preload = '--import=data:text/javascript;base64,' + base64.b64encode(OFFLINE.encode()).decode()
    return Matrix(dict(env, NODE_OPTIONS=preload), [*args, '--video', 'fast'], name=name, size=(90, 36))


def check_audio(home, system, *, first=False):
    path = home / 'audio.log'
    assert path.is_file(), (system, 'No offline game audio stream stopped')
    stops = [json.loads(line) for line in path.read_text().splitlines()]
    path.unlink()
    hz = 65536 if system == 'gba' else 131072
    assert stops and all(s['hz'] == hz and not s['drops'] for s in stops), stops
    assert stops[0]['speed'] == 1 and stops[0]['volume'] == (60 if first else VOLUME[system]), stops
    if first:
        assert [s['speed'] for s in stops[-3:]] == [1, 1, 4], stops
        # The last three streams end on mute, fast-forward and Pause.
        assert all(s['played'] and s['queued'] for s in stops[-3:]), stops
    else:
        assert len(stops) == 1 and stops[0]['played'] and stops[0]['queued'], stops
    if system != 'gba':
        assert stops[-1]['stereo'], stops


def choose_console(p, system, action=None):
    label = TITLES[system] + (' 1 game' if action else ' 0 games')
    p.choose('Select console', label, '/ 17')
    p.choose(label, TITLES[system], 'Enter ' + action if action else '▸ + Add game')
    if action:
        p.expect('▸ ' + system.upper() + ' ' + action, SORTS[system])


def add(p, system, again=False):
    filename = system.upper() + '.' + system
    p.step('enter', 'Tab Complete', filename, '.' + system + ' .zip')
    p.paste(filename)
    p.step('enter', 'Preview game', 'Add 1 game')
    action = 'Resume' if again else 'Play'
    p.choose('Add 1 game', 'Added · Save restored' if again else 'Game added',
             '▸ ' + system.upper() + ' ' + action, 'Enter ' + action)
    if not again:
        p.step('s', 'Sort games')
        p.choose(SORTS[system], TITLES[system] + ' ' + SORTS[system], 'Enter Play')


def controls(p, system, swapped):
    if system == 'gba':
        p.choose('Settings', 'Menu audio')
    else:
        p.step('esc', 'Save slots')
        p.choose('Settings', 'Apply to', 'This game')
        p.step('right', 'Apply to < All games >')
    p.step('end', '▸ Controls')
    rows = p.step('enter', '▸ Test controls', 'All games on ' + system.upper(), 'A Z', 'Mute M')
    shoulders = [row for row in rows if re.match(r'^[LR] ', row)]
    assert shoulders == (['L A', 'R S'] if system == 'gba' else []), rows
    if system == 'gba':
        p.choose('A Z', 'Bind A')
        p.step('m', 'Swap controls', 'A will use m. Mute will use z.')
        p.choose('Swap', '▸ A M', 'Mute Z')
        if swapped:
            p.choose('L A', 'Bind L')
            p.step('s', 'Swap controls', 'L will use s. R will use a.')
            p.choose('Swap', '▸ L S', 'R A')
    elif system == 'gb':
        p.choose('Mute M', 'Bind Mute')
        p.step('a', '▸ Mute A', 'A Z')
    p.step('esc', 'Menu audio')
    if system == 'gba':
        p.step('esc', '▸ Select console')
    else:
        p.step('esc', 'Save slots')
        p.step('esc', 'Resumed', 'Ctrl+D Detach')


def edges(p, keys, event):
    p.send(''.join(f'\x1b[{ord(k)};1:{event}u' for k in keys).encode())


def released(p, previous):
    if previous:
        edges(p, HELD[previous] + ' ', 2)
        p.settle(.10)
        edges(p, HELD[previous] + ' ', 3)
    p.settle(.16)
    rows = p.expect('Ctrl+D Detach')
    assert not any('Audio off' in line or '4×' in line for line in rows), rows


def exercise(p, home, system, previous, swapped):
    p.step('enter', 'Esc Pause', 'Ctrl+D Detach')
    released(p, previous)
    if system != 'gba':
        controls(p, system, swapped)
    p.step('h', gone='Ctrl+D Detach')
    p.step('h', 'Status on', 'Ctrl+D Detach')
    for level in {'gba': [50], 'gbc': [70], 'gb': [50, 40]}[system]:
        p.step('-' if level < 60 else '+', f'Volume {level}%')
    mute = {'gba': 'z', 'gbc': 'm', 'gb': 'a'}[system]
    p.step(mute, 'Muted')
    p.step(mute, f'Volume {VOLUME[system]}%', gone='Muted')
    p.settle(.12)
    if system in ('gba', 'gbc'):
        p.key('a' if system == 'gba' else 'z')
        p.settle(.10)
    edges(p, HELD[system] + ' ', 1)
    p.expect('4×')
    p.settle(.15)
    p.step('esc', 'Paused', 'Save & return home')
    check_audio(home, system, first=True)
    p.step('h', '▸ Select console')


def checkpoint(env, folder):
    system = folder.parent.name
    index = _record(folder / 'game.json', 'index')
    assert index['version'] == 2 and len(index['slots']) == 4
    saved = record(folder)
    assert (saved['width'], saved['height']) == ((240, 160) if system == 'gba' else (160, 144))
    assert saved['format'] == 'xrgb8888-le'
    path = folder / 'generations' / saved['id']

    def payload(part, filename):
        return _payload(path / filename, saved['payloads'][part], 16 << 20)

    frame = payload('frame', 'frame.bin')
    rgb = bytearray(len(frame) // 4 * 3)
    rgb[::3], rgb[1::3], rgb[2::3] = frame[2::4], frame[1::4], frame[::4]
    ram = payload('battery', 'battery.srm')
    assert len(ram) == 32768
    state = payload('state', 'state.bin')
    log = json.loads(node(env, """
        import {readFileSync} from 'node:fs'
        import {handheldLog} from './tests/fixtures/handhelds.mjs'
        import {keypadLog} from './tests/fixtures/keypad.mjs'
        const bytes = readFileSync(0)
        console.log(JSON.stringify(process.argv[1] === 'gba' ? keypadLog(bytes) : handheldLog(bytes)))
    """, system, data=ram if system == 'gba' else state[0x4400:0x6400]))
    assert log['count'] == len(log['samples']) > 0, 'Input history missing or wrapped'
    if system == 'gba':
        assert saved['cartridge'] == 'sram' and state[-16-len(ram):-16] == ram
    else:
        assert saved['cartridge'] == 'mbc3-rtc' and saved['clock'] == 'mbc3-v1'
        model = 0 if system == 'gb' else 128
        assert state[8] == model and log['model'] == ('dmg' if system == 'gb' else 'cgb')
        for i in range(4):
            marker = (64 if system == 'gb' else 128) + i
            assert log['banks'][i] == [ram[i*8192], ram[(i+1)*8192-1]] == [marker, 255-marker]
        clock = payload('clock', 'clock.bin')
        assert len(clock) == 26 and clock[:5] == b'M3C1' + bytes([model])
        assert state[0x4408:0x440d] == state[0x17f:0x184] == clock[21:]
        assert log['clock'] and not log['clock']['halt']
        assert int.from_bytes(clock[6:8], 'little') < 1000
        assert abs(int.from_bytes(clock[8:16], 'little') - saved['capturedAt']) < 1000
        log['clock'] = clock
    return dict(log, frame=saved['frameNumber'], active=saved['activeMs'], ram=ram, rgb=rgb)


def first_picture(p, saved, system):
    dims, _, rgb, _ = kitty(p.wire)
    assert dims == ((240, 160) if system == 'gba' else (160, 144)), (system, dims)
    assert rgb == saved['rgb'], (system, 'Wrong first picture', _digest(rgb), _digest(saved['rgb']))


def rtc_ms(registers):
    sec, minute, hour, days, flags = registers
    assert sec < 60 and minute < 60 and hour < 24 and not flags & 0x7e
    return (((days + (flags & 1)*256)*24 + hour)*60*60 + minute*60 + sec)*1000


def check_clock(old, new, paused):
    def live(c):
        return rtc_ms(c[16:21]) + int.from_bytes(c[6:8], 'little')

    period = 512 * 86400000
    elapsed = int.from_bytes(new[8:16], 'little') - int.from_bytes(old[8:16], 'little')
    assert elapsed >= 0 and (live(new) - live(old)) % period == elapsed
    if paused:
        assert old[21:] == new[21:]
    else:
        # Only an executing cartridge can refresh the latch.
        assert elapsed > 0 and (live(new) - rtc_ms(new[21:])) % period < 2000


def compare(before, after, system, paused=False):
    if paused:
        for key in ('active', 'frame', 'rgb', 'ram', 'samples'):
            assert after[key] == before[key], (system, key)
    else:
        frames = after['frame'] - before['frame']
        active = after['active'] - before['active']
        fps = 4194304 / 70224  # The three frame rates are equal.
        assert frames >= 4 and abs(frames - active * fps / 1000) < 2, (frames, active)
        assert after['samples'] == before['samples'] + [0]*frames, (system, 'Held input after resume')
        if system == 'gba':
            # The generated GBA program only appends new samples and advances its count.
            expected = bytearray(before['ram'])
            expected[:2] = after['count'].to_bytes(2, 'little')
            start = 2 + 2 * before['count']
            expected[start:start+2*frames] = bytes(2*frames)
            assert after['ram'] == expected
    if system != 'gba':
        assert after['ram'] == before['ram']
        check_clock(before['clock'], after['clock'], paused)


def check_maps(env, name, swapped):
    home = Path(env['HOME'])
    config = Path(env['TAMES_HOME']) / 'config.json'
    original = config.read_bytes()
    user = json.loads(original)
    gba = {'a': 'm', 'mute': 'z'}
    if swapped:
        gba.update(l='s', r='a')
    systems = user['overrides']['systems']
    assert systems == {'gba': {'bindings': gba}, 'gb': {'bindings': {'mute': 'a'}}}, systems

    def inspect(operation):
        return subprocess.run([command(name), 'config', operation], cwd=home, env=env,
                              text=True, capture_output=True, timeout=8)

    assert inspect('check').returncode == 0
    result = inspect('show')
    assert result.returncode == 0, result.stderr
    groups = dict(re.findall(r'^\[(\w+)]\n([^\[]+)', result.stdout, re.M))
    assert set(groups) == {'Shared', 'GBA', 'GBC', 'GB'}
    for system in TITLES:
        keys = dict(re.findall(r'^bindings\.(\w+)\s+(\S+)', groups[system.upper()], re.M))
        expected = {'a': 'z', 'b': 'x', 'mute': 'm', 'start': 'return', 'select': 'backspace'}
        if system == 'gba':
            expected.update(l='a', r='s')
        else:
            assert 'l' not in keys and 'r' not in keys
        expected.update(systems.get(system, {}).get('bindings', {}))
        assert expected.items() <= keys.items(), (system, keys)

    systems['gbc'] = {'bindings': {'l': 'a'}}
    broken = json.dumps(user).encode()
    config.write_bytes(broken)
    try:
        for operation in ('show', 'check'):
            error = inspect(operation)
            assert error.returncode and 'GBC' in error.stderr and 'bindings.l' in error.stderr, error
            assert config.read_bytes() == broken
    finally:
        config.write_bytes(original)


def check(home, name, other, order):
    data = home / 'data'
    env = dict(environment(home), TMPDIR=str(home), TERMGBA_HOME=str(data))
    require_candidate(env)
    keys = prepare(home, env)
    folders = {s: data / 'games' / key for s, key in keys.items()}
    copies = {s: data / 'roms' / (key + '.' + s) for s, key in keys.items()}
    saved = {}
    swapped = order[1] == 'gbc'

    def catalog():
        result = json.loads((data / 'library.json').read_bytes())['record']
        assert result['version'] == 2
        return result

    def detach(p, system, previous=None):
        p.expect('Resumed', 'Ctrl+D Detach')
        first_picture(p, saved[system], system)
        released(p, previous)
        p.key('ctrl+d')
        p.exit()
        check_audio(home, system)
        assert catalog()['target']['key'] == keys[system]
        current = checkpoint(env, folders[system])
        compare(saved[system], current, system)
        saved[system] = current

    def play_from_home(p, system, previous=None):
        choose_console(p, system, 'Resume')
        p.wire.clear()
        p.key('enter')
        detach(p, system, previous)

    def reopen_paused(system):
        with launch(env, other, '--resume-paused') as p:
            p.expect('Press a key to resume')
            first_picture(p, saved[system], system)
            p.key('ctrl+d')
            p.exit()
        assert not (home / 'audio.log').exists()
        current = checkpoint(env, folders[system])
        compare(saved[system], current, system, paused=True)
        saved[system] = current

    # One controller must visit all four stops. Never release Space or the
    # final button until after the next game has presented its first frame.
    previous = None
    with launch(env, name, '--menu') as p:
        p.expect('▸ Select console')
        controls(p, 'gba', swapped)
        for system in order[:-1]:
            choose_console(p, system)
            add(p, system)
            assert _digest(copies[system].read_bytes()) == folders[system].name
            exercise(p, home, system, previous, swapped)
            assert catalog()['target'] is None
            current = checkpoint(env, folders[system])
            samples = current['samples']
            expected = {'gba': {0, 1, 256 if swapped else 512}, 'gbc': {0, 1, 2}, 'gb': {0, 1}}
            assert set(samples) == expected[system] and samples[:4] == [0]*4, (system, samples)
            assert samples[-4:] == [2 if system == 'gbc' else 1]*4
            settings = json.loads((folders[system] / 'settings.json').read_bytes())
            assert settings == {'version': 2, 'overrides': {'volume': VOLUME[system]}}, settings
            saved[system] = current
            previous = system
        play_from_home(p, order[-1], previous)

    assert saved['gb']['ram'] != saved['gbc']['ram']
    assert saved['gb']['rgb'] != saved['gbc']['rgb']
    check_maps(env, other, swapped)
    reopen_paused('gba')
    for system in order[1:3]:
        with launch(env, name, 'resume', keys[system].replace('/', ':')) as p:
            detach(p, system)
        reopen_paused(system)

    # A missing or damaged private copy must not strand its identical twin.
    broken = order[1]
    before = {s: record(folder) for s, folder in folders.items()}
    with launch(env, other, '--menu') as p:
        choose_console(p, broken, 'Resume')
        p.step('r', '▸ Cancel', 'Remove copy')
        p.choose('Remove copy', 'Copy removed · Saves kept', '▸ + Add game')
        assert not copies[broken].exists()
        assert {row['game']['system'] for row in catalog()['entries'] if not row['hidden']} == set(order) - {broken}
        add(p, broken, again=True)
        p.step('esc', '▸ ' + TITLES[broken] + ' 1 game')
        p.step('esc', '▸ Select console')
        p.quit_home()
    assert before == {s: record(folder) for s, folder in folders.items()}
    assert _digest(copies[broken].read_bytes()) == folders[broken].name
    copies[broken].write_bytes(b'')
    with launch(env, name, '--menu') as p:
        choose_console(p, broken, 'Locate')
        p.step('enter', 'Tab Complete', 'Choose the original')
        p.step('esc', 'Enter Locate')
        p.step('esc', '▸ ' + TITLES[broken] + ' 1 game')
        p.step('esc', '▸ Select console')
        play_from_home(p, order[2])
    # The other command should automatically resume the healthy twin.
    twin = order[2]
    folder = folders[twin]
    with launch(env, other) as p:
        p.expect('Resumed', 'Ctrl+D Detach')
        first_picture(p, saved[twin], twin)
        released(p, None)
        p.step('esc', 'Save slots', 'Restart / Start fresh')
        check_audio(home, twin)
        p.choose('Restart / Start fresh', 'Start fresh?', '▸ Cancel', 'Before Start fresh')
        p.choose('Start fresh', 'Save slots', 'Save & return home')
        backup = generation(folder, _record(folder / 'game.json', 'index')['preReset'])
        boot = record(folder)
        assert boot['activeMs'] == 0 and 0 < boot['frameNumber'] < backup['frameNumber']
        assert backup['frameNumber'] > saved[twin]['frame']
        assert backup['payloads']['battery']['hash'] == _digest(saved[twin]['ram'])
        p.step('h', '▸ Select console')
        p.quit_home()
    assert record(folders['gba']) == before['gba']
    with launch(env, name, '--menu') as p:
        play_from_home(p, 'gba')
    assert record(folders[broken]) == before[broken]
    print(name, '→'.join(order), '· exact resumes, inputs, clocks, offline stereo and isolation passed', flush=True)


if __name__ == '__main__':
    if not __debug__:
        raise SystemExit('Enable Python assertions to run switch acceptance.')
    for name, other, order in [('tames', 'termgba', ('gba', 'gbc', 'gb', 'gba')),
                               ('termgba', 'tames', ('gba', 'gb', 'gbc', 'gba'))]:
        with tempfile.TemporaryDirectory(prefix='tames switch ') as tmp:
            check(Path(tmp).resolve(), name, other, order)
