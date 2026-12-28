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
import sys
import subprocess
import tempfile
import termios
import time
import zlib

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tests"))
from fixtures.candidate import ROOT, Terminal, record, command, text
from fixtures.raster import check_rasters


def resize(fd, cols, rows):
    size = struct.pack("HHHH", rows, cols, cols * 8, rows * 16)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, size)


def key(fd, letter):
    # Kitty disambiguation + key event reporting, including release.
    if letter == "ctrl+d":
        os.write(fd, b"\x1b[100;5:1u\x1b[100;5:3u")
    else:
        os.write(fd, f"\x1b[{ord(letter)};1:1u\x1b[{ord(letter)};1:3u".encode())


def check_frames(fd, child):
    # Each expected geometry is in terminal cells. Pixel dimensions are
    # independently checked against the transmitted RGB raster.
    cols, rows = 209, 56
    stages = iter([(165, 55, "f"), (209, 55, "h"), (209, 56, "resize"), (160, 48, "ctrl+d")])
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
    with Terminal(env) as pane:
        # A PTY read can end between menu rows. Wait for the second row
        # before checking that the first appeared in the same Home screen.
        data = pane.wait("Settings")
        assert "Selectconsole" in text(data)
        pane.settle()
        pane.key("q")
        pane.exit()
    for name in ("tames","termgba"):
        for option in ("--resume","--resume-paused"):
            with Terminal(env,[option],name=name) as pane:
                pane.exit(1)
                assert b"No game has been played" in pane.child.stderr.read()
    print("Verified demo-only Home and explicit resume behavior.")


def check_forced_text(env):
    path = str(Path(env["HOME"]) / "original.gba")
    subprocess.run(["node", "--input-type=module", "-e",
                    "import {testRom} from './src/diagnostics/test-rom.mjs';"
                    "import {writeFileSync} from 'node:fs'; writeFileSync(process.argv[1],testRom())",
                    path], cwd=ROOT, env=env, check=True)
    # The simulated terminal advertises Kitty but discards all placements.
    with Terminal(env,[path]) as pane:
        # The first picture can precede launch confirmation. Wait for the
        # live controls before sending a command to this game.
        data = pane.wait("Detach")
        assert b"a=t," in data
        pane.key("ctrl+d")
        pane.exit()
    with Terminal(env,["--video","blocks","--resume"],name="termgba") as pane:
        data = pane.wait("Detach")
        assert "Blocks" in text(data)
        pane.settle()
        assert b"a=t," not in data + pane.output
        pane.key("ctrl+d")
        pane.exit()
    print("Verified forced Blocks resume after discarded graphics.")


def main():
    check_rasters()
    with tempfile.TemporaryDirectory(prefix="termgba-pty-") as home:
        root = Path(home) / "data"
        env = dict(PATH=os.environ["PATH"], HOME=home, TERMGBA_HOME=str(root),
                   TERM="xterm-256color", TERM_PROGRAM="rex", COLORTERM="truecolor")
        master, slave = pty.openpty()
        try:
            resize(slave, 209, 56)
            child = subprocess.Popen(
                [command("tames"), "--test-rom"],
                cwd=ROOT, env=env, stdin=slave, stdout=slave, stderr=slave,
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
        assert not (root / "last.json").exists()
        assert json.loads((root / "format.json").read_bytes())["version"] == 2
        assert json.loads((root / "library.json").read_bytes())["record"]["entries"] == []
        save, = (root/"demos"/"stripe-v2"/"games"/"gba").iterdir()
        data = record(save)
        assert data["frameNumber"] > 0
        prefs = json.loads((save/"settings.json").read_bytes())["overrides"]
        assert prefs["layout"] == "fill" and prefs["statusRow"] is False
        check_no_personal_history(env)
        assert not (root / "last.json").exists()
        assert record(save) == data
        print("Verified detach, checkpoint, lock cleanup and clean exit.")
        check_forced_text(env)


if __name__ == "__main__":
    main()
