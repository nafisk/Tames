"""Exercise real stdout/controlling-terminal separation and OpenTUI sessions."""
import base64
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
import sys
import tempfile
import termios
import time
import tty
import zlib

FIXTURES = Path(__file__).resolve().parent
# This PTY answers Kitty queries regardless of the launching terminal.
os.environ["TERM_PROGRAM"] = "xterm"
master, slave = pty.openpty()
os.setsid()
fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
os.tcsetpgrp(slave, os.getpgrp())
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 640, 384))
saved = termios.tcgetattr(slave)
query = re.compile(rb"\x1b_G(?=[^\x1b]*a=q)[^\x1b]*?i=(\d+)[^\x1b]*\x1b\\|\x1b\[(14t|\?u|\?1004\$p|\?1004h|c)")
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
            if scale == "sixel":
                continue
            reply = b"EINVAL:refused" if scale == "deny" else b"OK"
            os.write(master, b"\x1b_Gi=" + image + b";" + reply + b"\x1b\\")
        elif kind == b"?1004h":
            # Ghostty 1.4 reports current focus on enable, even on re-enable.
            os.write(master, b"\x1b[I")
        elif kind == b"14t":
            if delay:
                time.sleep(0.05)
            h, w = (384*scale, 640*scale) if isinstance(scale, int) else (1280, 1920)
            if scale == "home":
                h, w = 896, 1672
            os.write(master, f"\x1b[4;{h};{w}t".encode())
        elif kind == b"?u":
            os.write(master, b"\x1b[?11u")
        elif kind == b"?1004$p":
            os.write(master, b"\x1b[?1004;1$y")
        else:
            os.write(master, b"\x1b[?64;1;4;22c" if scale == "sixel" else b"\x1b[?1;2c")

def wait_for_exit(child):
    # Keep reading until exit so a full PTY cannot block the final writes.
    # Capture cleanup sequences without sending replies to a restored shell.
    end = time.monotonic() + 5
    while child.poll() is None:
        remaining = end - time.monotonic()
        if remaining <= 0:
            raise subprocess.TimeoutExpired(child.args, 5)
        if select.select([master], [], [], min(remaining, .05))[0]:
            read_terminal(0)
    while select.select([master], [], [], 0)[0]:
        read_terminal(0)
    assert child.returncode == 0, child.returncode

def doctor(mode):
    captured.clear()
    pending.clear()
    if mode == "claimed":
        tty.setraw(slave)
    before = termios.tcgetattr(slave)
    args = ["node", FIXTURES.parents[1] / "terminal.mjs", "doctor"]
    if mode == "json":
        args.append("--json")
    with subprocess.Popen(args, stdin=slave, stdout=subprocess.PIPE if mode == "pipe" else slave,
                          stderr=subprocess.PIPE, preexec_fn=os.setpgrp if mode == "background" else None) as child:
        end = time.monotonic() + 5
        while child.poll() is None and time.monotonic() < end:
            if select.select([master], [], [], 0.05)[0]:
                read_terminal({"deny": "deny", "silent": 0}.get(mode, 2))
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
    elif mode in ("deny", "silent"):
        text = captured[captured.index(b"build"):]
        assert b"\x1b" not in text
        assert (b"unsupported" if mode == "deny" else b"untested") in text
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
                if scale == "home":
                    assert value["submitted"] and value["visible"] and value["art"], value
                    return value
                assert value['output']['submitted']
                print(value['epoch'], value['protocol'], value['pixels'], value['output']['method'])
                assert value['frame'] == 1  # Only the neutral boot frame.
                return value
    raise AssertionError(captured[-300:])

if "--home" in sys.argv or "--library" in sys.argv:
    library = "--library" in sys.argv
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 56, 209, 1672, 896))
    with tempfile.TemporaryDirectory() as root:
        env = dict(os.environ, TAMES_HOME=root, NODE_NO_WARNINGS="1")
        env.pop("NO_COLOR", None)
        with subprocess.Popen(["node", "--experimental-ffi", FIXTURES / "home.mjs", root, "library" if library else "home"],
                              env=env, stdin=slave, stdout=slave, stderr=subprocess.PIPE) as child:
            try:
                first = report(child, "home")
                while select.select([master], [], [], .02)[0]:
                    read_terminal("home")
                mark = len(captured)
                os.write(master, b"\x1b[B")
                second = report(child, "home")
                assert second["selectedRow"] > first["selectedRow"]
                if not library:
                    while select.select([master], [], [], .02)[0]:
                        read_terminal("home")
                    # Moving the traveler only changes its placement. Neither
                    # static image should be deleted or uploaded again.
                    headers = re.findall(rb"\x1b_G([^;\x1b]*)", captured[mark:])
                    commands = [dict(pair.split(b"=", 1) for pair in h.split(b",")) for h in headers]
                    assert [c.get(b"a") for c in commands] == [b"d", b"p"], commands
                    removed, placed = commands
                    assert removed[b"d"] == b"i" and removed[b"i"] == placed[b"i"]
                    assert b"\x1b[2J" not in captured[mark:]
                if library:
                    os.write(master, b"\x1b[B")
                    third = report(child, "home")
                    assert third["selectedRow"] > second["selectedRow"]
                os.write(master, b"q")
                wait_for_exit(child)
            finally:
                if child.poll() is None:
                    child.kill()
        assert captured.count(b"a=t,") >= 3 and captured.count(b"a=p,") >= (3 if library else 4)
        assert termios.tcgetattr(slave) == saved
        print("Library, cartridge and two same-size picture uploads OK" if library else
              "Home, handheld, logo, moving traveler and terminal cleanup OK")
    sys.exit(0)

candidate = sys.argv[1:] == ["--candidate-focus"]
if not candidate:
    for mode in ("foreground", "claimed", "pipe", "json", "background", "deny", "silent"):
        doctor(mode)
if "--doctor" in sys.argv:
    sys.exit(0)
captured.clear()
pending.clear()
with tempfile.TemporaryDirectory() as root:
    env = dict(os.environ, TAMES_HOME=root, NODE_NO_WARNINGS="1")
    args = ["node", "--experimental-ffi", FIXTURES / "pane.mjs", root]
    if candidate:
        args.append("--candidate-focus")
    with subprocess.Popen(args,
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
            continued = report(child, 1)
            assert continued["source"] == "kitty"
            mark = len(captured)
            os.write(master, b"\x1b[O\x1b[O\x1b[I\x1b[I")
            returned = report(child, 1)
            assert returned["epoch"] == continued["epoch"] + (0 if candidate else 1)
            assert returned["audio"]["status"] in ("available", "no-output")
            # A repeated focus-in can signal reattachment only after user input.
            if not candidate:
                os.write(master, b"\x1b[200~test\x1b[201~")
            os.write(master, b"\x1b[I")
            if candidate:
                assert not select.select([child.stderr], [], [], .45)[0]
                while select.select([master], [], [], 0)[0]:
                    read_terminal(1)
                for seq in (b"\x1b[14t", b"\x1b[2J", b"\x1b[?1049", b"\x1b[<u"):
                    assert seq not in captured[mark:], seq
                os.write(master, b"r")  # Only a confirmed reconnect may rebuild.
            attached = report(child, 2)
            assert attached["epoch"] == returned["epoch"] + 1
            assert attached["state"]["pixels"]["width"] == 1280
            os.write(master, b"\x1b[I")
            assert not select.select([child.stderr], [], [], .45)[0]
            for mode in ("deny", "sixel", "large"):
                mark = len(captured)
                os.write(master, b"r")
                result = report(child, mode)
                assert result["epoch"] == attached["epoch"] + 1
                attached = result
                while select.select([master], [], [], 0)[0]:
                    read_terminal(mode)
                output = result["output"]
                if mode == "large":
                    assert output["video"] == "Fast" and not output["smooth"], output
                    chunks = []
                    placed = False
                    for body in re.findall(rb"\x1b_G([^\x1b]+)\x1b\\", captured[mark:]):
                        header, _, data = body.partition(b";")
                        fields = dict(kv.split("=", 1) for kv in header.decode().split(","))
                        if fields.get("a") == "t":
                            assert (fields["s"], fields["v"]) == ("240", "160")
                            compressed = fields.get("o") == "z"
                            chunks = [data]
                        elif "a" not in fields and chunks:
                            chunks.append(data)
                        elif fields.get("a") == "p" and chunks:
                            assert (fields["c"], fields["r"]) == ("80", "23"), fields
                            assert (fields["w"], fields["h"]) == ("240", "160"), fields
                            raw = base64.b64decode(b"".join(chunks), validate=True)
                            rgb = zlib.decompress(raw) if compressed else raw
                            expected = b"".join(((i*7919) & 0xffffff).to_bytes(3, "big") for i in range(38400))
                            assert rgb == expected
                            placed = True
                    assert placed
                else:
                    assert output["video"] == "Blocks" and "retry" in output["method"], result
                    assert b"a=t," not in captured[mark:]
                    if mode == "sixel":
                        assert result["graphics"] == result["protocol"] == "sixel"
                        assert "Sixel size limit" in output["method"]
                        assert not re.search(rb"\x1bP[0-9;]*q",captured[mark:])
            os.write(master, b"d")
            wait_for_exit(child)
        finally:
            if child.poll() is None:
                child.kill()
        # Darwin sets PENDIN until the first read readiness check after
        # switching back to canonical mode. No replies should remain.
        assert not select.select([slave], [], [], 0)[0]
        assert termios.tcgetattr(slave) == saved
        for enable, disable in [(b">11u", b"<u"), (b"?1049h", b"?1049l")]:
            counts = [captured.count(b"\x1b[" + seq) for seq in (enable, disable)]
            assert counts[0] == counts[1] >= 2, (enable, counts)
print("Paused attach, same-grid zoom, reconnect, retry, continue and focus OK")
