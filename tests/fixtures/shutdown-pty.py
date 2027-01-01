"""A private foreground terminal for signal and process-loss checks."""
import fcntl
import json
import os
from pathlib import Path
import pty
import select
import signal
import struct
import subprocess
import sys
import termios
import time

node, fixture, root, case = sys.argv[1:]
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 80, 640, 384))
before = termios.tcgetattr(slave)
os.set_blocking(master, False)
data = bytearray()
reports = bytearray()


def drain():
    while True:
        try:
            chunk = os.read(master, 16384)
        except BlockingIOError:
            return
        if not chunk:
            return
        data.extend(chunk)


def attach():
    os.setsid()
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)


def line():
    deadline = time.monotonic() + 12
    while b'\n' not in reports:
        remaining = deadline - time.monotonic()
        assert remaining > 0, ('report timeout', reports[-180:])
        readers = [child.stderr]
        if master >= 0:
            readers.append(master)
        active = select.select(readers, [], [], remaining)[0]
        if master in active:
            data.extend(os.read(master, 16384))
        if child.stderr in active:
            chunk = os.read(child.stderr.fileno(), 16384)
            assert chunk, ('incomplete report', reports[-180:])
            reports.extend(chunk)
    end = reports.index(b'\n') + 1
    report = reports[:end]
    del reports[:end]
    assert report.startswith(b'{'), report
    return json.loads(report)


if case in ('interrupt', 'double-term'):
    os.environ['NODE_OPTIONS'] = '--import=' + Path(fixture).with_name('cut-detach.mjs').as_uri()
if case == 'retry':
    os.environ['NODE_OPTIONS'] = '--import=' + Path(fixture).with_name('save-fault.mjs').as_uri()
with subprocess.Popen([node, '--experimental-ffi', '--disable-warning=ExperimentalWarning', fixture, root, case], stdin=slave, stdout=slave,
                      stderr=subprocess.PIPE, preexec_fn=attach, bufsize=0) as child:
    try:
        ready = line()
        assert ready['raw'] and ready['frame'] > 0
        if case in ('runner', 'view'):
            os.kill(ready[case], signal.SIGKILL)
        elif case in ('hangup', 'view-hangup'):
            if case == 'view-hangup':
                os.kill(ready['view'], signal.SIGKILL)
            os.close(master)
            master = -1
        elif case == 'signal':
            os.killpg(child.pid, signal.SIGINT)
        elif case in ('term', 'double-term'):
            os.killpg(child.pid, signal.SIGTERM)
        elif case in ('detach', 'interrupt', 'measure'):
            os.write(master, b'dd')
        elif case == 'retry':
            os.write(master, b'd')
            blocked = line()
            assert blocked == {'closed': False, 'saved': False, 'reason': 'storage',
                               'raw': True, 'uncertain': True, 'locked': True}, blocked
            assert not termios.tcgetattr(slave)[3] & termios.ICANON
            for name in ('view', 'runner'):
                os.kill(ready[name], 0)
            os.write(master, b'r')
        result = line()
        for name in ('view', 'runner'):
            try:
                os.kill(ready[name], 0)
                raise AssertionError('orphan ' + name)
            except ProcessLookupError:
                pass
        if master >= 0:
            assert termios.tcgetattr(slave)[3] == before[3]
            drain()
            for seq in [b'\x1b[>11u', b'\x1b[<u', b'\x1b[?1049h', b'\x1b[?1049l']:
                assert data.count(seq) == 1, (seq, data.count(seq), data[-180:])
            assert b'\x1b[?25h' in data
            if case == 'measure':
                result['observed'] = len(data)
        os.kill(child.pid, signal.SIGUSR2)
        assert child.wait(timeout=6) == 0
        print(json.dumps(result))
    finally:
        if child.poll() is None:
            os.killpg(child.pid, signal.SIGKILL)
