#!/usr/bin/env python3
"""Drive both installed commands from a fresh HOME and verify saved positions."""
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import zipfile

from candidate import (CONSOLES, ROOT, Player, cartridge, environment, expected_systems,
                       generation, record, _digest, _json, _record)

NAMES = ('Dock', 'Lake', 'Tower', 'Pass')
PAUSE = ('Resume Esc', 'Save & return home H', 'Save & detach Ctrl+D',
         'Save slots', 'Restart…', 'Settings')


def picker(p, system):
    header = f'~ .{system} .zip'
    lines = p.expect('Add game', 'Paste or drag a ROM path', header, '› |Path or cd <folder>',
                     'Enter Browse', 'Tab Complete', gone='Incoming/')
    assert lines[lines.index(header) + 1] == '› |Path or cd <folder>', lines


def add_folder(p, system, systems, north):
    console = CONSOLES[system]
    p.choose('Select console', '▸ Game Boy Advance 0 games', '1 / 17')
    disabled_names = [label for key, label in CONSOLES.items() if key not in systems]
    for disabled in [*disabled_names, 'NES']:
        p.choose(disabled + ' Coming soon', disabled + ' is coming soon. Choose another console.')
    p.choose(console + ' 0 games', '▸ + Add game', f'Choose a .{system} file.')
    p.focus('+ Add game')
    p.key('enter')
    picker(p, system)
    p.paste('cd Incoming')
    p.step('enter', f'~/Incoming .{system} .zip', '|Path or cd <folder>', f'South.{system}')
    for value, message in [(f'missing.{system}', 'Path not found.'),
                           ('open .', 'Unsupported command. Use cd <folder>, ls, or enter a file path.')]:
        p.paste(value)
        p.step('enter', f'~/Incoming .{system} .zip', value + '|', message, 'Esc Clear')
        p.step('esc', '|Path or cd <folder>', gone=message)
    p.step('down', 'I Preview folder')
    p.step('i', 'Preview folder', '2 new · 0 duplicate · 0 unsupported · 0 skipped',
           north + ' Ready', f'South.{system} Ready', 'Add 2 games')
    p.choose('Add 2 games', '2 games added', '▸ North Play', 'Enter Play')
    p.step('s', 'Sort games')
    p.choose('A to Z', console + ' A to Z', '▸ North Play')
    p.focus('South')
    p.expect('▸ South Play', 'Enter Play')
    p.step('esc', '▸ ' + console + ' 2 games')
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


def readd(p, source, managed, system):
    console = CONSOLES[system]
    p.choose('Select console', '▸ ' + console + ' 2 games')
    p.choose(console + ' 2 games', '▸ South Resume', 'Enter Resume')
    p.step('right', 'Automatic Resume', '← Close', 'Start fresh Review',
           *(f'Slot {i} · {name} Load' for i, name in enumerate(NAMES, 1)))
    p.step('left', 'R Remove', gone='Slot 4')
    p.step('r', 'Remove South?', '▸ Cancel', 'Only a verified Tames copy will be deleted.',
           'Your original file, saved progress and settings stay safe.')
    p.choose('Remove copy', 'Copy removed · Saves kept', '▸ North Play')
    assert not managed.exists() and source.exists()
    p.step('esc', '▸ ' + console + ' 1 game')
    p.choose(console + ' 1 game', '▸ North Play', 'Enter Play')
    p.key('a')
    picker(p, system)
    p.step('enter', '▸ ../', 'Incoming/')
    p.paste('Incoming/' + source.name)
    p.expect('Enter Preview', gone='▸ ../')
    p.step('enter', source.name, 'Re-add removed game.', 'Enter Add to library', 'Esc Back')
    p.step('enter', 'Added · Save restored', '▸ South Resume', 'Enter Resume')
    assert managed.read_bytes() == source.read_bytes()


def stale_control(home, folder, saved):
    # Slot 4 is a real, still readable generation from the earlier Pause.
    # Change only the pointer in a copy, with a valid envelope checksum.
    copy = shutil.copytree(folder, home / 'stale' / folder.parent.name / folder.name)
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
    p.choose('Restart…', 'Start fresh?', '▸ Cancel', 'Before Start fresh')
    p.choose('Start fresh', *PAUSE)
    pins = index()
    assert pins['undo'] == undo
    paused = generation(folder, pins['preReset'])
    boot = record(folder)
    assert boot['activeMs'] == 0 and 0 < boot['frameNumber'] < paused['frameNumber']
    assert paused['frameNumber'] > generation(folder, undo)['frameNumber']
    p.choose('Restart…', 'All four slots are full.', 'Replace backup only', '▸ Cancel')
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


def check(home, name, other, system, systems):
    console = CONSOLES[system]
    data = home / 'data'

    def catalog():
        return json.loads((data / 'library.json').read_bytes())['record']

    incoming = home / 'Incoming'
    incoming.mkdir()
    rom = cartridge(environment(home), system, type=0x10, ramSize=3)
    source = incoming / f'South.{system}'
    source.write_bytes(rom)
    # Change one unused padding byte for a second, distinct game.
    north = rom[:-1] + b'\x01'
    if system == 'gba':
        other_file = incoming / 'North.gba'
        other_file.write_bytes(north)
    else:
        other_file = incoming / 'North.zip'
        with zipfile.ZipFile(other_file, 'w', zipfile.ZIP_DEFLATED) as archive:
            archive.writestr(f'North.{system}', north)
    north_key = system + '/' + _digest(north)
    key = system + '/' + _digest(rom)
    folder = data / 'games' / key
    managed = data / 'roms' / (key + '.' + system)

    def launch(name, *args):
        # Keep each console count on its own row in the vertical layout.
        return Player(environment(home), args, name=name, size=(90, 36))

    with launch(name) as p:
        add_folder(p, system, systems, other_file.name)
    if system != 'gba':
        # Import uses a stereo test cartridge. Mute the private game session
        # once the launcher has initialized its v2 folder.
        config = data / 'config.json'
        with config.open('x') as f:
            json.dump({'version': 2, 'overrides': {'muted': True, 'menuAudio': False}}, f)
        config.chmod(0o600)
    before = catalog()
    assert before['version'] == 2 and before['lastPlayableSystem'] == system
    assert before['views'] == {system: {'sort': 'alphabetical', 'selectedKey': key, 'scroll': 0}}
    assert len(before['entries']) == 2 and all(row['activity'] is None for row in before['entries'])
    assert before['target'] is None and managed.read_bytes() == rom
    assert (data / 'roms' / (north_key + '.' + system)).read_bytes() == north

    with launch(other, 'library') as p:
        p.expect(console + ' A to Z', '▸ South Play', 'Enter Play')
        save_slots(p)
        assert catalog()['target'] is None
        first = record(folder)
        index = _record(folder / 'game.json', 'index')
        assert index['version'] == 2
        slots = index['slots']
        assert tuple(slot['name'] for slot in slots) == NAMES
        assert len({slot['ref']['id'] for slot in slots}) == 4
        for slot in slots:
            ref = slot['ref']
            snapshot = generation(folder, ref)
            assert snapshot['frameNumber'] == first['frameNumber']
            assert snapshot['clock'] == first['clock']
            assert snapshot['payloads']['frame']['hash'] == first['payloads']['frame']['hash']
        readd(p, source, managed, system)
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
        p.choose('Select console', '▸ ' + console + ' 2 games')
        p.choose(console + ' 2 games', '▸ North Resume')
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
    assert saved['frameNumber'] > first['frameNumber'] > 0
    if system == 'gba':
        assert saved['build']['abi'] == 4
    else:
        assert saved['build']['adapter'] == 'mgba-gb' and (saved['width'], saved['height']) == (160, 144)
        for position in (first, north_saved, saved):
            assert position['cartridge'] == 'mbc3-rtc' and 'clock' in position['payloads']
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
    if system != 'gba':
        assert all('clock' in position['payloads'] for position in (resumed, restored))
    print(system, name, other, '· import, switch, four slots, re-add, load, detach, resume, restart, restore and undo verified', flush=True)


def archive_budget(home, system):
    env = environment(home)
    rom = cartridge(env, system, type=0x1b, ramSize=4, romSize=8)
    assert len(rom) == 8 << 20
    path = home / 'Limit.zip'
    # Each measurement starts after module loading, without fixture allocations.
    script = """
        import assert from 'node:assert/strict'
        import {v2Registry as registry} from './src/systems/registry.mjs'
        import {withSource} from './src/data/library/source.mjs'
        import {readZipGame} from './src/data/library/zip-stream.mjs'
        const [path, system, digest] = process.argv.slice(1)
        assert.equal(registry.profile(system).maxBytes, 8 << 20)
        const idle = process.resourceUsage().maxRSS
        const read = withSource(path, source => readZipGame(source, 0, {registry, system}))
        if (digest === 'EZIP') await assert.rejects(read, {code: 'EZIP'})
        else assert.deepEqual((await read).game, {system, digest})
        const growth = process.resourceUsage().maxRSS - idle
        console.log(JSON.stringify({system, archiveKiB:growth, rejected:digest === 'EZIP'}))
        assert.ok(idle > 0 && growth >= 0 && growth <= 48 * 1024)
    """
    for method in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
        for extra in (b'', b'x'):
            with zipfile.ZipFile(path, 'w', method) as archive:
                archive.writestr('Limit.' + system, rom + extra)
            subprocess.run(['node', '--input-type=module', '-e', script, path, system,
                            'EZIP' if extra else _digest(rom)], env=env, cwd=ROOT, check=True, timeout=15)


if __name__ == '__main__':
    systems = expected_systems()
    for system in systems:
        if system != 'gba':
            with tempfile.TemporaryDirectory(prefix='tames archive ') as tmp:
                archive_budget(Path(tmp), system)
        for pair in (('tames', 'termgba'), ('termgba', 'tames')):
            with tempfile.TemporaryDirectory(prefix='tames import ') as tmp:
                check(Path(tmp).resolve(), *pair, system, systems)
