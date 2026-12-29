"""A private terminal for testing the installed commands. No personal HOME."""
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pty
import re
from runpy import run_path
import select
import signal
import struct
import subprocess
import termios
import time
import zlib

ROOT = Path(__file__).resolve().parents[2]
replay = run_path(str(ROOT / 'tests/fixtures/settings-pty.py'))
TTY_PART = replay['TTY_PART']
QUERY = re.compile(rb"\x1b_G(?=[^\x1b]*a=q)[^\x1b]*?i=(\d+)[^\x1b]*\x1b\\|\x1b\[(14t|\?u|\?1004\$p|\?1004h|c)")
CONTROL = re.compile(rb"\x1b[_P\]][^\x1b]*\x1b\\|\x1b\[[0-?]*[ -/]*[@-~]")

CONSOLES = {'gba': 'Game Boy Advance', 'gbc': 'Game Boy Color', 'gb': 'Game Boy'}

def expected_systems():
    script = """
        import assert from 'node:assert/strict'
        import {expectedSystems} from './scripts/verify-release.mjs'
        import {v2Registry} from './src/systems/registry.mjs'
        assert.deepEqual(v2Registry.ids, expectedSystems)
        console.log(JSON.stringify(expectedSystems))
    """
    return json.loads(subprocess.check_output(['node', '--input-type=module', '-e', script], cwd=ROOT))

def cartridge(env, system, **header):
    script = """
        import {testRom} from './src/diagnostics/test-rom.mjs'
        import {handheld} from './tests/fixtures/handhelds.mjs'
        const [system, header] = process.argv.slice(1)
        process.stdout.write(system === 'gba' ? testRom() : handheld(JSON.parse(header)))
    """
    if system != 'gba':
        header['model'] = {'gb': 'dmg', 'gbc': 'cgb'}[system]
    return subprocess.check_output(['node', '--input-type=module', '-e', script, system, json.dumps(header)],
                                   env=env, cwd=ROOT)

def environment(home):
    return dict(PATH=os.environ["PATH"], HOME=str(home), TAMES_HOME=str(Path(home)/"data"),
                TERM="xterm-256color", TERM_PROGRAM="rex", COLORTERM="truecolor")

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

def offline_audio(env):
    preload = '--import=data:text/javascript;base64,' + base64.b64encode(OFFLINE.encode()).decode()
    return dict(env, NODE_OPTIONS=preload)

def text(data):
    return re.sub(r"\s+", "", CONTROL.sub(b"", data).decode("utf-8", "ignore"))

def command(name):
    return str(ROOT/".native"/"bin"/name)

def _digest(data):
    return hashlib.sha256(data).hexdigest()


def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode()


def _record(path, kind, expected=None):
    data = path.read_bytes()
    if expected is not None:
        assert _digest(data) == expected, 'Wrong generation hash'
    value = json.loads(data)['record']
    assert value['kind'] == kind
    assert data == _json({'record': value, 'checksum': _digest(_json(value))}), 'Bad record checksum'
    return value


def _v1(index):
    # Legacy fixture homes have a single known writer.
    only, = index['histories']
    return only['fingerprint'], only['current']


def _v2(index):
    active = index['automatic']
    assert isinstance(active, dict), 'No resolved automatic position'
    ref = active['ref']
    matches = [entry for entry in index['histories'] if entry['current']['id'] == ref['id']]
    assert len(matches) == 1, 'Expected one active generation'
    assert matches[0]['fingerprint'] == active['fingerprint'] and matches[0]['current'] == ref
    assert sum(row['fingerprint'] == active['fingerprint'] for row in index['histories']) == 1
    return active['fingerprint'], ref


def _payload(path, meta, maximum):
    assert 0 < meta['stored'] <= meta['decoded'] <= maximum
    assert path.stat().st_size == meta['stored']
    data = path.read_bytes()
    if meta['encoding'] == 'deflate':
        assert _digest(data) == meta['storedHash']
        decoder = zlib.decompressobj(-15)
        data = decoder.decompress(data, meta['decoded'] + 1)
        assert decoder.eof and not decoder.unused_data and not decoder.unconsumed_tail
    else:
        assert meta['encoding'] == 'raw'
    assert len(data) == meta['decoded'] and _digest(data) == meta['hash'], 'Changed saved bytes'
    return data


def record(folder):
    index = _record(folder/'game.json', 'index')
    assert index['game'] == {'system': folder.parent.name, 'digest': folder.name}
    fingerprint, ref = {1: _v1, 2: _v2}[index['version']](index)
    manifest = generation(folder, ref)
    fields = ('adapter', 'revision', 'patch', 'abi', 'serialization', 'options')
    assert _digest(_json([manifest['build'][field] for field in fields])) == fingerprint
    return manifest


def generation(folder, ref):
    assert re.fullmatch('[0-9a-f]{32}', ref['id'])
    path = folder/'generations'/ref['id']
    manifest = _record(path/'manifest.json', 'manifest', ref['hash'])
    assert manifest['game'] == {'system': folder.parent.name, 'digest': folder.name}
    assert manifest['id'] == ref['id']
    payloads = manifest['payloads']
    _payload(path/'state.bin', payloads['state'], 16 << 20)
    frame = _payload(path/'frame.bin', payloads['frame'], 16 << 20)
    assert len(frame) == manifest['width'] * manifest['height'] * 4
    if manifest['clock'] == 'mbc3-v1':
        assert 'clock' in payloads and folder.parent.name in ('gb', 'gbc')
    for key, filename, maximum in [('battery', 'battery.srm', 1 << 20), ('clock', 'clock.bin', 65536)]:
        if key in payloads:
            data = _payload(path/filename, payloads[key], maximum)
            if key == 'clock' and folder.parent.name in ('gb', 'gbc'):
                assert manifest['clock'] == 'mbc3-v1' and len(data) == 26
                assert data[:5] == (b'M3C1\x80' if folder.parent.name == 'gbc' else b'M3C1\x00')
    return manifest

class Terminal:
    echo_focus = False

    def __init__(self, env, args=(), name="tames", size=(80,24), graphics=True, releases=True, checkout=ROOT,
                 executable=None,cell=(8,16),cwd=None,shared_stderr=False):
        self.master,self.slave = pty.openpty()
        self.original = termios.tcgetattr(self.slave)
        self.pending,self.output = bytearray(),bytearray()
        self.graphics,self.releases = graphics,releases
        self.cw,self.ch=cell
        self.resize(*size, notify=False)
        if cwd is None:
            cwd = checkout if executable else env["HOME"]
        self.child = subprocess.Popen([executable or checkout/".native"/"bin"/name, *args], cwd=cwd, env=env, stdin=self.slave,
            stdout=self.slave, stderr=subprocess.STDOUT if shared_stderr else subprocess.PIPE,
            start_new_session=True)

    def resize(self, cols, rows, notify=True):
        self.cols,self.rows = cols,rows
        fcntl.ioctl(self.slave,termios.TIOCSWINSZ,struct.pack("HHHH",rows,cols,cols*self.cw,rows*self.ch))
        if notify:
            self.child.send_signal(signal.SIGWINCH)

    def send(self, data):
        os.write(self.master, data)

    def key(self, key):
        if key == "ctrl+d":
            self.send(b"\x1b[100;5:1u\x1b[100;5:3u" if self.releases else b"\x04")
            return
        if key == "cmd+d":
            self.send(b"\x1b[100;9:1u\x1b[100;9:3u")
            return
        codes={"enter":13,"esc":27,"menu":57364,"up":57352,"down":57353,"left":57350,"right":57351,"end":57357}
        if self.releases and (len(key)==1 or key in codes):
            code = ord(key) if len(key)==1 else codes[key]
            self.send(f"\x1b[{code};1:1u\x1b[{code};1:3u".encode())
        else:
            self.send({"up":b"\x1b[A","down":b"\x1b[B","left":b"\x1b[D","right":b"\x1b[C",
                       "enter":b"\r","esc":b"\x1b","menu":b"\x1bOP","end":b"\x1b[F"}.get(key,key.encode()))

    def errors(self):
        return self.child.stderr.read() if self.child.stderr else self.output

    def read(self, timeout=.05):
        if not select.select([self.master],[],[],timeout)[0]:
            return
        data = os.read(self.master,65536)
        self.output.extend(data)
        self.pending.extend(data)
        while match := QUERY.search(self.pending):
            image,kind = match.groups()
            del self.pending[:match.end()]
            if image:
                if self.graphics=='sixel':
                    continue  # A Sixel-only terminal ignores Kitty APCs.
                self.send(b"\x1b_Gi="+image+(b";OK\x1b\\" if self.graphics is True else b";EINVAL\x1b\\"))
            elif kind==b"?1004h":
                if self.echo_focus:
                    self.send(b"\x1b[I")
            elif kind==b"14t":
                self.send(f"\x1b[4;{self.rows*self.ch};{self.cols*self.cw}t".encode())
            elif kind==b"?u":
                if self.releases:
                    self.send(b"\x1b[?11u")
            elif kind==b"?1004$p":
                self.send(b"\x1b[?1004;1$y")
            else:
                self.send(b"\x1b[?64;1;4;22c" if self.graphics=='sixel' else b"\x1b[?1;2c")
        if len(self.pending)>16384:
            del self.pending[:-8192]

    def wait(self, expected, timeout=8):
        end = time.monotonic()+timeout
        # Keep the raw offset even for labels split by cursor and style changes.
        offset = 0
        visible = bytearray()
        if isinstance(expected, str):
            label = expected.replace(" ", "").encode()
        while True:
            if isinstance(expected, bytes):
                start = self.output.find(expected)
                offset = start + len(expected) if start >= 0 else 0
                found = start >= 0
            else:
                found = False
                while part := TTY_PART.match(self.output, offset):
                    offset = part.end()
                    token = part[0]
                    if not token.startswith(b"\x1b") and not token.decode().isspace():
                        visible.extend(token)
                        if visible.endswith(label):
                            found = True
                            break
            if found:
                data = bytes(self.output[:offset])
                del self.output[:offset]
                return data
            remaining = end - time.monotonic()
            if remaining <= 0:
                break
            if self.child.poll() is not None and not select.select([self.master],[],[],0)[0]:
                break
            self.read(min(.05, remaining))
        errors = self.errors()[-250:] if self.child.poll() is not None else b""
        raise AssertionError((expected,self.child.poll(),text(self.output)[-240:],errors))

    def settle(self, seconds=.10):
        end = time.monotonic()+seconds
        while (remaining := end-time.monotonic()) > 0:
            self.read(min(.01,remaining))

    def press(self,key,seconds=0):
        # Raw callers can match a label mid-paint, before input is enabled.
        self.settle(.06)
        self.output.clear()
        self.key(key)
        self.settle(seconds)

    def exit(self, code=0):
        end = time.monotonic()+6
        while self.child.poll() is None and time.monotonic()<end:
            self.read()
        assert self.child.wait(timeout=1)==code, (self.child.returncode,self.errors()[-300:])
        assert termios.tcgetattr(self.slave)==self.original, "raw terminal after exit"
        try:
            os.killpg(self.child.pid,0)
        except ProcessLookupError:
            return
        raise AssertionError("a child is still running")

    def __enter__(self):
        return self

    def __exit__(self,*args):
        if self.child.poll() is None:
            os.killpg(self.child.pid,signal.SIGKILL)
            self.child.wait()
        if self.child.stderr:
            self.child.stderr.close()
        os.close(self.master)
        os.close(self.slave)


class Player(Terminal):
    """Read the current screen, including incremental menu paints."""
    def resize(self, cols, rows, notify=True):
        super().resize(cols, rows, notify)
        self.screen = replay['Screen'](cols, rows)
        self.screen.touched = set()
        self.screen.clears = self.screen.switches = 0

    def lines(self):
        offset = 0
        while part := TTY_PART.match(self.output, offset):
            self.screen.apply(part[0])
            offset = part.end()
        del self.output[:offset]
        return [' '.join(line.split()) for line in self.screen.lines()]

    def expect(self, *labels, gone=None, before=None, timeout=8):
        end = time.monotonic() + timeout
        while True:
            lines = self.lines()
            visible = ' '.join(filter(None, lines))
            if not self.screen.synced and lines != before and all(
                    any(label in line for line in lines) if label.startswith('▸ ') else label in visible
                    for label in labels) and (not gone or gone not in visible):
                assert 'Check setup' not in visible and 'Reload settings' not in visible, lines
                # The controller receives the paint receipt on private IPC after the
                # terminal write. Immediate input can still be rejected in that gap.
                self.settle(.06)
                return lines
            remaining = end - time.monotonic()
            if remaining <= 0:
                raise AssertionError((labels, gone, visible))
            if self.child.poll() is not None:
                raise AssertionError((labels, visible, self.errors()[-400:]))
            self.read(min(.05, remaining))

    def step(self, key, *labels, gone=None, timeout=8):
        self.read(0)
        before = self.lines()
        if key in ('up','down','end') and gone is None and any(label.startswith('▸ ') for label in labels):
            gone = next((line for line in before if line.startswith('▸ ')), None)
        self.key(key)
        return self.expect(*labels, gone=gone, before=before, timeout=timeout)

    def paste(self, value):
        before = self.lines()
        self.send(b'\x1b[200~' + value.encode() + b'\x1b[201~')
        self.expect(value + '|', before=before)

    def focus(self, label):
        lines = self.expect('▸ ', label)
        seen = set()
        while True:
            current, = (i for i, line in enumerate(lines) if line.startswith('▸ '))
            selected = '▸ ' + label
            if lines[current] == selected or lines[current].startswith(selected + ' '):
                return
            # A heading such as "Load Slot 1?" can share the button's prefix.
            target = label if label in lines else next(
                (line for line in lines if line.startswith(label + ' ')), None)
            assert lines[current] not in seen and target is not None, (label, lines)
            seen.add(lines[current])
            direction = 'down' if target in lines[current + 1:] else 'up'
            lines = self.step(direction, '▸ ', gone=lines[current])

    def choose(self, label, *next_labels):
        self.focus(label)
        return self.step('enter', *next_labels)

    def quit_home(self):
        self.focus('Quit')
        self.key('enter')
        self.exit()


if __name__ == '__main__':
    import sys
    import tempfile
    from unittest import TestCase

    with tempfile.TemporaryDirectory() as home, Player(
            environment(home), ['-c', 'input()'], executable=sys.executable) as p:
        # Force a split escape and two markers in the same read.
        p.output.extend(b'First\x1b[3')
        os.write(p.slave, b'1m row\x1b[0mSecond')
        assert p.wait('First row') == b'First\x1b[31m row'
        assert p.wait(b'\x1b[0m') == b'\x1b[0m'
        assert p.wait('Second') == b'Second'

        p.output.extend('▸ First\r\n  Second'.encode())
        p.expect('▸ First')
        for label in ('▸ First', '▸ Second'):
            with TestCase().assertRaises(AssertionError):
                p.step('down', label, timeout=.03)
        p.output.extend(b'\x1b[1;1H \x1b[2;1H\xe2')
        os.write(p.slave, b'\x96\xb8')
        p.expect('▸ Second', timeout=1)
