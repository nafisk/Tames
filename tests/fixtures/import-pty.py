#!/usr/bin/env python3
"""Drive both installed commands from a fresh HOME and verify saved positions."""
import json
from pathlib import Path
import shutil
import subprocess
import tempfile

from candidate import ROOT, Player, environment, generation, record, _digest, _json, _record

NAMES = ('Dock', 'Lake', 'Tower', 'Pass')
PAUSE = ('Resume Esc', 'Save & return home H', 'Save & detach Ctrl+D',
         'Save slots', 'Restart / Start fresh', 'Settings')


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
    manifest = generation(copy, ref)
    assert manifest['frameNumber'] < saved['frameNumber']
    index['automatic']['ref'] = ref
    path.write_bytes(_json({'record': index, 'checksum': _digest(_json(index))}))
    try:
        record(copy)
    except AssertionError as error:
        assert str(error) == 'Expected one active generation', error
    else:
        raise AssertionError('Accepted a stale automatic position')


def restart_and_undo(p, folder, undo, slots):
    def index():
        current = _record(folder / 'game.json', 'index')
        assert current['version'] == 2 and current['slots'] == slots
        return current

    p.expect('Resumed', 'Ctrl+D Detach')
    p.settle(.2)
    p.step('esc', *PAUSE)
    p.choose('Restart / Start fresh', 'Start fresh?', '▸ Cancel', 'Before Start fresh')
    p.choose('Start fresh', *PAUSE)
    pins = index()
    assert pins['undo'] == undo
    paused = generation(folder, pins['preReset'])
    boot = record(folder)
    assert boot['activeMs'] == 0 and 0 < boot['frameNumber'] < paused['frameNumber']
    assert paused['frameNumber'] > generation(folder, undo)['frameNumber']
    p.choose('Restart / Start fresh', 'All four slots are full.', 'Replace backup only', '▸ Cancel')
    p.step('enter', *PAUSE)
    assert index() == pins

    p.choose('Save slots', 'Automatic progress View', 'Before Start fresh', 'Undo Load')
    p.choose('Before Start fresh', '▸ Restore', 'Dismiss')
    p.choose('Restore', '▸ Cancel', 'This uses the backup.')
    p.choose('Restore', *PAUSE)
    assert record(folder) == paused
    assert index()['preReset'] is None and index()['undo'] == undo
    p.choose('Save slots', 'Automatic progress View', 'Dismiss undo')
    p.choose('Undo Load', '▸ Cancel', 'clear Undo Load')
    p.choose('Undo Load', 'Automatic progress View')
    assert record(folder) == generation(folder, undo) and index()['undo'] is None
    p.step('esc', *PAUSE)
    p.step('h', '▸ Select console')
    p.quit_home()


def check(home, name, other):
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
    north = rom[:-1] + b'\x01'
    (incoming / 'North.gba').write_bytes(north)
    north_key = 'gba/' + _digest(north)
    digest = _digest(rom)
    key = 'gba/' + digest
    folder = data / 'games' / key
    managed = data / 'roms' / (key + '.gba')

    def launch(name, *args):
        # Keep each console count on its own row in the vertical layout.
        return Player(environment(home), args, name=name, size=(90, 36))

    with launch(name) as p:
        add_folder(p)
    before = catalog()
    assert before['version'] == 2 and before['lastPlayableSystem'] == 'gba'
    assert before['views'] == {'gba': {'sort': 'alphabetical', 'selectedKey': key, 'scroll': 0}}
    assert len(before['entries']) == 2 and all(row['activity'] is None for row in before['entries'])
    assert before['target'] is None and managed.read_bytes() == rom

    with launch(other, 'library') as p:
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
            snapshot = generation(folder, ref)
            assert snapshot['frameNumber'] == first['frameNumber']
            assert snapshot['payloads']['frame']['hash'] == first['payloads']['frame']['hash']
        readd(p, source, managed)
        # Switch via Home and leave independent automatic positions for both titles.
        p.step('up', '▸ North Play', 'Enter Play')
        p.step('enter', 'Ctrl+D Detach')
        p.settle(.2)
        p.step('esc', 'North', *PAUSE)
        assert catalog()['target']['key'] == north_key
        p.step('h', '▸ Select console')
        north_saved = record(data / 'games' / north_key)
        assert north_saved['frameNumber'] > 0 and record(folder) == first
        assert catalog()['target'] is None
        p.choose('Select console', '▸ Game Boy Advance 2 games')
        p.choose('Game Boy Advance 2 games', '▸ North Resume')
        p.step('down', '▸ South Resume', 'Enter Resume')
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
    with launch(name, '--resume-paused') as p:
        p.expect('Press a key to resume')
        p.key('ctrl+d')
        p.exit()
    resumed = record(folder)
    for field in ('frameNumber', 'activeMs'):
        assert resumed[field] == saved[field]
    for part in ('frame', 'battery'):
        assert resumed['payloads'][part]['hash'] == saved['payloads'][part]['hash']
    with launch(name) as p:
        restart_and_undo(p, folder, index['automatic']['ref'], slots)
    assert catalog()['target'] is None and record(data / 'games' / north_key) == north_saved
    restored = record(folder)
    for part in ('frame', 'battery'):
        assert restored['payloads'][part]['hash'] == first['payloads'][part]['hash']
    assert restored['frameNumber'] == first['frameNumber']
    print(name, other, '· import, switch, four slots, re-add, load, detach, resume, restart, restore and undo verified', flush=True)


if __name__ == '__main__':
    for pair in (('tames', 'termgba'), ('termgba', 'tames')):
        with tempfile.TemporaryDirectory(prefix='tames import ') as tmp:
            check(Path(tmp).resolve(), *pair)
