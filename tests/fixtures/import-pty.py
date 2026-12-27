#!/usr/bin/env python3
"""Drive the private v2 player from an empty HOME, then rehearse offline retry."""
import json
from pathlib import Path
from runpy import run_path
import shutil
import subprocess
import sys
import tempfile
import time

from candidate import ROOT, Terminal, environment, record, _digest, _json, _record

FIXTURES = ROOT / 'tests/fixtures'
REPLAY = run_path(str(FIXTURES / 'settings-pty.py'))
NAMES = ('Dock', 'Lake', 'Tower', 'Pass')
PAUSE = ('Resume Esc', 'Save & return home H', 'Save & detach Ctrl+D',
         'Save slots', 'Restart / Start fresh', 'Settings')


class Player(Terminal):
    def __init__(self, home, name, *args):
        env = environment(home)
        env['TERMGBA_HOME'] = env['TAMES_HOME']
        argv = ['--experimental-ffi', FIXTURES / 'candidate-launch.mjs', home / name, *args]
        # Use the vertical console list so each count shares its console's row.
        super().__init__(env, argv, checkout=home, executable='node', size=(90, 36))
        self.screen = REPLAY['Screen'](self.cols, self.rows)
        self.screen.touched = set()
        self.screen.clears = self.screen.switches = 0

    def expect(self, *labels, gone=None):
        # Replay complete tokens only. A previous repaint must not satisfy a new action.
        end = time.monotonic() + 8
        while time.monotonic() < end:
            self.read()
            offset = 0
            while part := REPLAY['TTY_PART'].match(self.output, offset):
                self.screen.apply(part[0])
                offset = part.end()
            del self.output[:offset]
            lines = [' '.join(line.split()) for line in self.screen.lines()]
            visible = ' '.join(filter(None, lines))
            if not self.screen.synced and all(label in visible for label in labels) and (
                    not gone or gone not in visible):
                assert 'Check setup' not in visible and 'Reload settings' not in visible, lines
                self.settle(.06)  # Let the controller receive the paint acknowledgement.
                return lines
            if self.child.poll() is not None:
                raise AssertionError((labels, visible, self.child.stderr.read()[-400:]))
        raise AssertionError((labels, gone, visible))

    def step(self, key, *labels, gone=None):
        self.key(key)
        return self.expect(*labels, gone=gone)

    def paste(self, value):
        self.send(b'\x1b[200~' + value.encode() + b'\x1b[201~')
        self.expect(value + '|')

    def focus(self, label):
        lines = self.expect('▸ ', label)
        seen = set()
        while True:
            current, = (i for i, line in enumerate(lines) if line.startswith('▸ '))
            selected = '▸ ' + label
            if lines[current] == selected or lines[current].startswith(selected + ' '):
                return
            assert lines[current] not in seen and label in lines, (label, lines)
            seen.add(lines[current])
            direction = 'down' if lines.index(label) > current else 'up'
            lines = self.step(direction, '▸ ', gone=lines[current])

    def choose(self, label, *next_labels):
        self.focus(label)
        return self.step('enter', *next_labels)

    def quit_home(self):
        self.focus('Quit')
        self.key('enter')
        self.exit()


def picker(p, directory, entry):
    header = directory + ' .gba .zip'
    lines = p.expect(header, '› |Path or cd <folder>', entry, 'Tab Complete')
    top = lines.index(header)
    assert lines[top + 1] == '› |Path or cd <folder>' and entry in lines[top + 2:], lines


def add_folder(p):
    p.choose('Select console', '▸ Game Boy Advance 0 games', '1 / 17')
    p.choose('Game Boy Color Coming soon', 'Game Boy Color is coming soon. Choose another console.')
    p.choose('Game Boy Advance 0 games', '▸ + Add game', 'Choose a .gba file.')
    p.focus('+ Add game')
    p.key('enter')
    picker(p, '~', 'Incoming/')
    p.paste('cd Incoming')
    p.step('enter', '~/Incoming')
    picker(p, '~/Incoming', 'South.gba')
    for value, message in [('missing.gba', 'Path not found.'),
                           ('open .', 'Unsupported command. Use cd <folder>, ls, or enter a file path.')]:
        p.paste(value)
        p.step('enter', '~/Incoming .gba .zip', value + '|', message, 'Esc Clear')
        p.step('esc', '|Path or cd <folder>', gone=message)
    p.step('down', 'I Preview folder')
    p.step('i', 'Preview folder', '2 new · 0 duplicate · 0 unsupported · 0 skipped',
           'North.gba Ready', 'South.gba Ready', 'Add 2 games')
    p.choose('Add 2 games', '2 games added', '▸ North Play', 'Enter Play')
    p.step('s', 'Sort games')
    p.choose('A to Z', 'Game Boy Advance A to Z', '▸ North Play')
    p.focus('South')
    p.expect('▸ South Play', 'Enter Play')
    p.step('esc', '▸ Game Boy Advance 2 games')
    p.step('esc', '▸ Select console')
    p.quit_home()


def save_slots(p):
    p.step('enter', 'Esc Pause', 'Ctrl+D Detach')
    p.settle(.2)  # Advance past the generated cartridge's boot frames.
    p.step('esc', 'Paused', *PAUSE)
    p.step('/', 'Esc Close search')
    p.paste('slots')
    p.expect('▸ Save slots', 'Enter Open', gone='Save & detach')
    p.step('esc', *PAUSE, gone='Close search')
    rows = p.choose('Save slots', 'Automatic progress View', 'Enter Save')
    assert [line.removeprefix('▸ ') for line in rows if 'Slot ' in line] == [
        f'Slot {i} Empty' for i in range(1, 5)], rows
    for i, name in enumerate(NAMES, 1):
        p.choose(f'Slot {i} Empty', f'Name slot {i}', 'Enter Save')
        p.paste(name)
        p.step('enter', f'▸ Slot {i} · {name} Saved', 'Enter Open')
    p.expect('All four slots are full.')
    p.step('esc', *PAUSE)
    p.choose('Save & return home H', '▸ Select console')


def readd(p, source, managed):
    p.choose('Select console', '▸ Game Boy Advance 2 games')
    p.choose('Game Boy Advance 2 games', '▸ South Resume', 'Enter Resume')
    p.step('right', 'Automatic Resume', '← Close', 'Start fresh Review',
           *(f'Slot {i} · {name} Load' for i, name in enumerate(NAMES, 1)))
    p.step('left', 'R Remove', gone='Slot 4')
    p.step('r', 'Remove South?', '▸ Cancel', 'Only a verified Tames copy will be deleted.',
           'Your original file, saved progress and settings stay safe.')
    p.choose('Remove copy', 'Copy removed · Saves kept', '▸ North Play')
    assert not managed.exists() and source.exists()
    p.step('esc', '▸ Game Boy Advance 1 game')
    p.choose('Game Boy Advance 1 game', '▸ North Play', 'Enter Play')
    p.key('a')
    picker(p, '~', 'Incoming/')
    p.paste('Incoming/South.gba')
    p.step('enter', 'Preview game', 'Re-add removed game.', 'Add 1 game')
    p.choose('Add 1 game', 'Added · Save restored', '▸ South Resume', 'Enter Resume')
    assert managed.read_bytes() == source.read_bytes()


def stale_control(home, folder, saved):
    # Slot 4 is a real, still readable generation from the earlier Pause.
    # Change only the pointer in a copy, with a valid envelope checksum.
    copy = shutil.copytree(folder, home / 'stale' / 'gba' / folder.name)
    assert record(copy) == saved
    path = copy / 'game.json'
    index = _record(path, 'index')
    ref = index['slots'][3]['ref']
    manifest = _record(copy / 'generations' / ref['id'] / 'manifest.json', 'manifest', ref['hash'])
    assert manifest['frameNumber'] < saved['frameNumber']
    index['automatic']['ref'] = ref
    path.write_bytes(_json({'record': index, 'checksum': _digest(_json(index))}))
    try:
        record(copy)
    except AssertionError as error:
        assert str(error) == 'Expected one active generation', error
    else:
        raise AssertionError('Accepted a stale automatic position')


def check(home):
    data = home / 'data'

    def catalog():
        return json.loads((data / 'library.json').read_bytes())['record']

    incoming = home / 'Incoming'
    incoming.mkdir()
    rom = subprocess.check_output(['node', '--input-type=module', '-e',
        "import {testRom} from './src/diagnostics/test-rom.mjs'; process.stdout.write(testRom())"],
        env=environment(home), cwd=ROOT)
    source = incoming / 'South.gba'
    source.write_bytes(rom)
    # Change one unused padding byte for a second, distinct game.
    (incoming / 'North.gba').write_bytes(rom[:-1] + b'\x01')
    digest = _digest(rom)
    key = 'gba/' + digest
    folder = data / 'games' / key
    managed = data / 'roms' / (key + '.gba')

    with Player(home, 'tames') as p:
        add_folder(p)
    before = catalog()
    assert before['version'] == 2 and before['lastPlayableSystem'] == 'gba'
    assert before['views'] == {'gba': {'sort': 'alphabetical', 'selectedKey': key, 'scroll': 0}}
    assert len(before['entries']) == 2 and all(row['activity'] is None for row in before['entries'])
    assert before['target'] is None and managed.read_bytes() == rom

    with Player(home, 'termgba', 'library') as p:
        p.expect('Game Boy Advance A to Z', '▸ South Play', 'Enter Play')
        save_slots(p)
        assert catalog()['target'] is None
        first = record(folder)
        index = _record(folder / 'game.json', 'index')
        slots = index['slots']
        assert tuple(slot['name'] for slot in slots) == NAMES
        assert len({slot['ref']['id'] for slot in slots}) == 4
        for slot in slots:
            ref = slot['ref']
            snapshot = _record(folder / 'generations' / ref['id'] / 'manifest.json', 'manifest', ref['hash'])
            assert snapshot['frameNumber'] == first['frameNumber']
            assert snapshot['payloads']['frame']['hash'] == first['payloads']['frame']['hash']
        readd(p, source, managed)
        assert record(folder) == first
        p.step('right', 'Automatic Resume', 'Slot 1 · Dock Load')
        p.choose('Slot 1 · Dock Load', 'Load Slot 1?', 'Undo Load')
        p.choose('Load', 'Resumed', 'Ctrl+D Detach')
        assert _record(folder / 'game.json', 'index')['undo'] == index['automatic']['ref']
        p.settle(.2)
        p.step('esc', *PAUSE)
        p.focus('Save & detach Ctrl+D')
        p.key('enter')
        p.exit()
    saved = record(folder)
    assert saved['build']['abi'] == 4 and saved['frameNumber'] > first['frameNumber'] > 0
    assert catalog()['target']['key'] == key and source.read_bytes() == rom
    assert _record(folder / 'game.json', 'index')['slots'] == slots
    stale_control(home, folder, saved)
    with Player(home, 'tames', '--resume-paused') as p:
        p.expect('Press a key to resume')
        p.key('ctrl+d')
        p.exit()
    resumed = record(folder)
    for field in ('frameNumber', 'activeMs'):
        assert resumed[field] == saved[field]
    for part in ('frame', 'battery'):
        assert resumed['payloads'][part]['hash'] == saved['payloads'][part]['hash']
    print('Candidate · import, counts, console view, Pause, four slots, re-add, load, undo and stale save verified', flush=True)


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='tames-import-') as tmp:
        home = Path(tmp).resolve()
        check(home)
        subprocess.run([sys.executable, '-B', FIXTURES / 'upgrade-pty.py', '--candidate'],
                       cwd=ROOT, check=True)
