"""Exercise real stdout/controlling-terminal separation and OpenTUI sessions."""
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time
import tty

master, slave = pty.openpty()
os.setsid()
fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
os.tcsetpgrp(slave, os.getpgrp())
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 640, 384))
saved = termios.tcgetattr(slave)
query = re.compile(rb"\x1b_G(?=[^\x1b]*a=q)[^\x1b]*?i=(\d+)[^\x1b]*\x1b\\|\x1b\[(14t|\?u|\?1004\$p|c)")
captured = bytearray()
pending = bytearray()

def read_terminal(scale, delay=False):
    data = os.read(master, 65536)
    captured.extend(data)
    pending.extend(data)
    while match := query.search(pending):
        image, kind = match.groups()
        del pending[:match.end()]
        if not scale:
            continue
        if image:
            os.write(master, b"\x1b_Gi=" + image + b";OK\x1b\\")
        elif kind == b"14t":
            if delay:
                time.sleep(0.05)
            os.write(master, f"\x1b[4;{384*scale};{640*scale}t".encode())
        elif kind == b"?u":
            os.write(master, b"\x1b[?11u")
        elif kind == b"?1004$p":
            os.write(master, b"\x1b[?1004;1$y")
        else:
            os.write(master, b"\x1b[?1;2c")

def doctor(mode):
    captured.clear()
    pending.clear()
    if mode == "claimed":
        tty.setraw(slave)
    before = termios.tcgetattr(slave)
    args = ["node", "terminal.mjs", "doctor"]
    if mode == "json":
        args.append("--json")
    with subprocess.Popen(args, stdin=slave, stdout=subprocess.PIPE if mode == "pipe" else slave,
                          stderr=subprocess.PIPE, preexec_fn=os.setpgrp if mode == "background" else None) as child:
        end = time.monotonic() + 5
        while child.poll() is None and time.monotonic() < end:
            if select.select([master], [], [], 0.05)[0]:
                read_terminal(2)
        out, err = child.communicate(timeout=1)
        assert child.returncode == 0 and not err, err
        while select.select([master], [], [], 0)[0]:
            read_terminal(2)
    assert termios.tcgetattr(slave) == before
    termios.tcsetattr(slave, termios.TCSANOW, saved)
    if mode == "foreground":
        assert captured.count(b"\x1b[>11u") == captured.count(b"\x1b[<u") == 1
        assert b"1280" in captured and b"kitty" in captured, captured
        assert b"\x1b" not in captured[captured.index(b"build"):]
    else:
        assert b"\x1b" not in captured and b"untested" in (out or captured), captured
        if mode == "json":
            assert json.loads(captured)["version"] == 1
    print("doctor", mode, "OK")

def report(child, scale):
    end = time.monotonic() + 6
    while time.monotonic() < end:
        for fd in select.select([master, child.stderr], [], [], 0.2)[0]:
            if fd == master:
                read_terminal(scale, True)
            else:
                line = child.stderr.readline()
                assert line.startswith(b"{"), (line, child.poll(), captured[-300:])
                value = json.loads(line)
                print(value['epoch'], value['protocol'], value['pixels'], value['source'])
                assert value['frame'] == 0
                return value
    raise AssertionError(captured[-300:])

for mode in ("foreground", "claimed", "pipe", "json", "background"):
    doctor(mode)
if "--doctor" in sys.argv:
    sys.exit(0)
captured.clear()
pending.clear()
with tempfile.TemporaryDirectory() as root:
    env = dict(os.environ, TAMES_HOME=root, NODE_NO_WARNINGS="1")
    with subprocess.Popen(["node", "--experimental-ffi", "fixtures/pane.mjs", root],
                          env=env, stdin=slave, stdout=slave, stderr=subprocess.PIPE) as child:
        try:
            first = report(child, 1)
            assert first["protocol"] == "kitty" and first["source"] == "kitty"
            os.kill(child.pid, signal.SIGWINCH)
            zoom = report(child, 2)
            assert zoom["protocol"] == "kitty" and zoom["state"]["pixels"]["width"] == 1280
            os.write(master, b"r")
            lost = report(child, 0)
            assert lost["protocol"] == "blocks" and lost["source"] == "legacy" and "retry" in lost["reason"]
            os.write(master, b"g")
            assert report(child, 1)["protocol"] == "kitty"
            os.kill(child.pid, signal.SIGCONT)
            assert report(child, 1)["source"] == "kitty"
            os.write(master, b"\x1b[I")
            assert report(child, 1)["audio"]["status"] in ("available", "no-output")
            os.write(master, b"d")
            assert child.wait(timeout=5) == 0
        finally:
            if child.poll() is None:
                child.kill()
        while select.select([master], [], [], 0)[0]:
            read_terminal(0)
        # Darwin sets PENDIN until the first read readiness check after
        # switching back to canonical mode. No replies should remain.
        assert not select.select([slave], [], [], 0)[0]
        assert termios.tcgetattr(slave) == saved
        for enable, disable in [(b">11u", b"<u"), (b"?1049h", b"?1049l")]:
            counts = [captured.count(b"\x1b[" + seq) for seq in (enable, disable)]
            assert counts[0] == counts[1] >= 2, (enable, counts)
print("Paused attach, same-grid zoom, reconnect, retry, continue and focus OK")
