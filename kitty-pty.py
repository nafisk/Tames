"""Exercise the real --test-rom process using a simulated Kitty terminal."""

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
import tempfile
import termios
import time
import zlib


def resize(fd, cols, rows):
    size = struct.pack("HHHH", rows, cols, cols * 8, rows * 16)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, size)


def key(fd, letter):
    # Kitty disambiguation + key event reporting, including release.
    os.write(fd, f"\x1b[{ord(letter)};1:1u\x1b[{ord(letter)};1:3u".encode())


def check_frames(fd, child):
    # Each expected geometry is in terminal cells. Pixel dimensions are
    # independently checked against the transmitted RGB raster.
    cols, rows = 209, 56
    stages = iter([(165, 55, "f"), (209, 55, "h"), (209, 56, "resize"), (160, 48, "d")])
    width, height, action = next(stages)
    token = re.compile(rb"\x1b_G([^\x1b]*)\x1b\\|\x1b\[(?:14t|>0q|\?u|c|\?1049l)")
    pending = bytearray()
    image = None
    observed = set()
    deadline = time.monotonic() + 6
    while time.monotonic() < deadline:
        if not select.select([fd], [], [], 0.1)[0]:
            if child.poll() is not None:
                break
            continue
        pending.extend(os.read(fd, 65536))
        while match := token.search(pending):
            command, body = match.group(0, 1)
            del pending[:match.end()]
            if command == b"\x1b[14t":
                os.write(fd, f"\x1b[4;{rows * 16};{cols * 8}t".encode())
            elif command == b"\x1b[>0q":
                os.write(fd, b"\x1bP>|rex(1.0.1)\x1b\\")
            elif command == b"\x1b[?u":
                os.write(fd, b"\x1b[?15u")
            elif command == b"\x1b[c":
                os.write(fd, b"\x1b[?1;2c")
            elif command == b"\x1b[?1049l":
                assert action == "exit", f"Terminal closed before {action}"
                return
            else:
                header, _, payload = body.partition(b";")
                fields = dict(kv.split("=", 1) for kv in header.decode().split(","))
                kind = fields.get("a")
                if kind == "q":
                    os.write(fd, f"\x1b_Gi={fields['i']};OK\x1b\\".encode())
                elif kind == "t":
                    image = fields
                    chunks = [payload]
                elif kind is None and image:
                    chunks.append(payload)
                elif kind == "p" and image and fields["i"] == image["i"]:
                    # Upload without placement is invisible. Wait for both,
                    # ignoring transient startup frames and old sizes in flight.
                    geometry = tuple(int(v) for v in (fields["c"], fields["r"], image["s"], image["v"]))
                    observed.add(geometry)
                    if geometry != (width, height, width * 8, height * 16) or action == "exit":
                        continue
                    assert image.get("o") == "z" and image["f"] == "24", image
                    pixels = zlib.decompress(base64.b64decode(b"".join(chunks), validate=True))
                    assert len(pixels) == width * 8 * height * 16 * 3
                    # The original ROM draws one moving mint band on navy.
                    # Checking a column catches transparency, BGR and interpolation.
                    stride = width * 8 * 3
                    sample = [pixels[i:i+3] for i in range(stride // 2, len(pixels), stride)]
                    mint = bytes.fromhex("4afbbd")
                    if action == "f" and len(set(sample)) == 1:
                        continue  # The ROM briefly blanks the display on entry.
                    assert set(sample) == {mint, bytes.fromhex("102852")}, set(sample)
                    assert abs(sample.count(mint) - len(sample) / 10) <= 1
                    print(f"Verified Kitty placement {width}×{height}, RGB {width * 8}×{height * 16}")
                    if action == "resize":
                        cols, rows = 160, 48
                        resize(fd, cols, rows)
                        child.send_signal(signal.SIGWINCH)
                    else:
                        key(fd, action)
                    width, height, action = next(stages, (0, 0, "exit"))
                    deadline = time.monotonic() + 6
        # Keep partial APC chunks and control sequences split across PTY reads.
        if len(pending) > 16384:
            del pending[:-8192]
    raise AssertionError(f"Waiting for {width}×{height} before {action}, observed {observed}, tail {pending[-160:]!r}")


def check_no_personal_history(env):
    """Exercise the real launch routes after the built-in demo detaches."""
    for args in ([], ["--resume"], ["--resume-paused"]):
        master, slave = pty.openpty()
        try:
            result = subprocess.run(
                ["node", "--experimental-ffi", "terminal.mjs", *args],
                cwd=Path(__file__).resolve().parent, env=env, stdin=slave, stdout=slave,
                stderr=subprocess.PIPE, timeout=5,
            )
            if args:
                assert result.returncode != 0 and b"No personal game" in result.stderr
            else:
                assert result.returncode == 0, result.stderr
                assert select.select([master], [], [], 1)[0]
                output = os.read(master, 4096)
                assert b"Open game" in output and b"Try demo" in output
                assert b"\x1b[?1049h" not in output
        finally:
            os.close(master)
            os.close(slave)
    print("Verified demo-only Home and explicit resume behavior.")


def check_forced_text(env):
    root = Path(__file__).resolve().parent
    path = str(Path(env["HOME"]) / "original.gba")
    subprocess.run(["node", "--input-type=module", "-e",
                    "import {testRom} from './test-rom.mjs';"
                    "import {writeFileSync} from 'node:fs'; writeFileSync(process.argv[1],testRom())",
                    path], cwd=root, env=env, check=True)
    # The simulated terminal advertises Kitty but discards all placements.
    for args in ([path], ["--video", "blocks", "--resume"]):
        master, slave = pty.openpty()
        resize(slave, 80, 24)
        child = subprocess.Popen(["node", "--experimental-ffi", "terminal.mjs", *args],
                                 cwd=root, env=env, stdin=slave, stdout=slave, stderr=subprocess.PIPE)
        try:
            captured = bytearray()
            end = time.monotonic() + 5
            detached = answered = False
            while child.poll() is None and time.monotonic() < end:
                if not select.select([master], [], [], .05)[0]:
                    continue
                captured.extend(os.read(master, 65536))
                if not answered and b"\x1b[14t" in captured:
                    os.write(master, b"\x1b_Gi=31337;OK\x1b\\\x1b[?11u\x1b[4;384;640t")
                    answered = True
                uploaded = re.search(rb"\x1b_G[^\x1b]*a=t,", captured)
                if len(args) > 1:
                    assert not uploaded
                if not detached and answered and (uploaded if len(args) == 1 else b"Blocks" in captured):
                    key(master, "d")
                    detached = True
            assert detached and child.wait(timeout=2) == 0, captured[-120:]
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()
            os.close(master)
            os.close(slave)
    print("Verified forced Blocks resume after discarded graphics.")


def main():
    with tempfile.TemporaryDirectory(prefix="termgba-pty-") as home:
        env = dict(PATH=os.environ["PATH"], HOME=home, TERMGBA_HOME=home,
                   TERM="xterm-256color", TERM_PROGRAM="rex", COLORTERM="truecolor")
        master, slave = pty.openpty()
        try:
            resize(slave, 209, 56)
            child = subprocess.Popen(
                ["node", "--experimental-ffi", "terminal.mjs", "--test-rom"],
                cwd=Path(__file__).resolve().parent, env=env, stdin=slave, stdout=slave, stderr=slave,
            )
            try:
                check_frames(master, child)
                status = child.wait(timeout=3)
                assert status == 0, f"terminal.mjs exited with {status}"
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait()
        finally:
            os.close(master)
            os.close(slave)
        assert not (Path(home) / "last.json").exists()
        save = Path(home) / "demos" / "stripe-v1" / "stripe-v1.json"
        data = json.loads(save.read_text())
        assert data["id"] == "stripe-v1"
        assert data["frames"] > 0 and data["game"]["state"] and data["game"]["picture"]
        assert data["layout"] == "Fill" and data["hideHud"] is True
        assert not Path(str(save) + ".pid").exists()
        check_no_personal_history(env)
        assert not (Path(home) / "last.json").exists()
        assert json.loads(save.read_text()) == data
        print("Verified detach, checkpoint, lock cleanup and clean exit.")
        check_forced_text(env)


if __name__ == "__main__":
    main()
