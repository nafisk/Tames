"""A private terminal for testing the installed commands. No personal HOME."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pty
import re
import select
import signal
import struct
import subprocess
import termios
import time
import zlib

ROOT = Path(__file__).resolve().parents[2]
QUERY = re.compile(rb"\x1b_G(?=[^\x1b]*a=q)[^\x1b]*?i=(\d+)[^\x1b]*\x1b\\|\x1b\[(14t|\?u|\?1004\$p|\?1004h|c)")
CONTROL = re.compile(rb"\x1b[_P\]][^\x1b]*\x1b\\|\x1b\[[0-?]*[ -/]*[@-~]")

def environment(home):
    return dict(PATH=os.environ["PATH"], HOME=str(home), TAMES_HOME=str(Path(home)/"data"),
                TERM="xterm-256color", TERM_PROGRAM="rex", COLORTERM="truecolor")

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
    assert re.fullmatch('[0-9a-f]{32}', ref['id'])
    generation = folder/'generations'/ref['id']
    manifest = _record(generation/'manifest.json', 'manifest', ref['hash'])
    assert manifest['game'] == index['game'] and manifest['id'] == ref['id']
    fields = ('adapter', 'revision', 'patch', 'abi', 'serialization', 'options')
    assert _digest(_json([manifest['build'][field] for field in fields])) == fingerprint
    _payload(generation/'state.bin', manifest['payloads']['state'], 16 << 20)
    frame = _payload(generation/'frame.bin', manifest['payloads']['frame'], 16 << 20)
    assert len(frame) == manifest['width'] * manifest['height'] * 4
    return manifest

class Terminal:
    echo_focus = False

    def __init__(self, env, args=(), name="tames", size=(80,24), graphics=True, releases=True, checkout=ROOT,
                 executable=None,cell=(8,16)):
        self.master,self.slave = pty.openpty()
        self.original = termios.tcgetattr(self.slave)
        self.pending,self.output = bytearray(),bytearray()
        self.graphics,self.releases = graphics,releases
        self.cw,self.ch=cell
        self.resize(*size, notify=False)
        self.child = subprocess.Popen([executable or checkout/".native"/"bin"/name, *args], cwd=checkout, env=env, stdin=self.slave,
            stdout=self.slave, stderr=subprocess.PIPE, start_new_session=True)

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
        while time.monotonic()<end:
            self.read()
            if (expected in self.output if isinstance(expected,bytes) else
                    expected.replace(" ","") in text(self.output)):
                data = bytes(self.output)
                self.output.clear()
                return data
            if self.child.poll() is not None:
                break
        errors = self.child.stderr.read()[-250:] if self.child.poll() is not None else b""
        raise AssertionError((expected,self.child.poll(),text(self.output)[-240:],errors))

    def settle(self, seconds=.10):
        end = time.monotonic()+seconds
        while time.monotonic()<end:
            self.read(.01)

    def press(self,key,seconds=.15):
        self.settle(.06)
        self.output.clear()
        self.key(key)
        self.settle(seconds)

    def exit(self, code=0):
        end = time.monotonic()+6
        while self.child.poll() is None and time.monotonic()<end:
            self.read()
        assert self.child.wait(timeout=1)==code, (self.child.returncode,self.child.stderr.read()[-300:])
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
        self.child.stderr.close()
        os.close(self.master)
        os.close(self.slave)
