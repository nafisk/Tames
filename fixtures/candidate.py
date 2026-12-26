"""A private terminal for testing the installed commands. No personal HOME."""
import fcntl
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

ROOT = Path(__file__).resolve().parent.parent
QUERY = re.compile(rb"\x1b_G(?=[^\x1b]*a=q)[^\x1b]*?i=(\d+)[^\x1b]*\x1b\\|\x1b\[(14t|\?u|\?1004\$p|\?1004h|c)")
CONTROL = re.compile(rb"\x1b[_P\]][^\x1b]*\x1b\\|\x1b\[[0-?]*[ -/]*[@-~]")

def environment(home):
    return dict(PATH=os.environ["PATH"], HOME=str(home), TAMES_HOME=str(Path(home)/"data"),
                TERM="xterm-256color", TERM_PROGRAM="rex", COLORTERM="truecolor")

def text(data):
    return re.sub(r"\s+", "", CONTROL.sub(b"", data).decode("utf-8", "ignore"))

def command(name):
    return str(ROOT/".native"/"bin"/name)

def record(folder):
    index = json.loads((folder/"game.json").read_bytes())["record"]
    ref = index["histories"][0]["current"]
    generation = folder/"generations"/ref["id"]
    manifest = json.loads((generation/"manifest.json").read_bytes())["record"]
    assert (generation/"state.bin").stat().st_size == manifest["payloads"]["state"]["stored"]
    assert (generation/"frame.bin").stat().st_size == manifest["payloads"]["frame"]["stored"]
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
