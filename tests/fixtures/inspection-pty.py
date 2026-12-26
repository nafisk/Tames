"""Capture the TTY stream including any unintended probes on /dev/tty."""
import fcntl
import os
import pty
import select
import subprocess
import sys
import termios

master, slave = pty.openpty()
os.setsid()
fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
os.tcsetpgrp(slave, os.getpgrp())
background = sys.argv[1] == 'background'
with subprocess.Popen(sys.argv[2:], stdin=slave, stdout=slave, stderr=subprocess.PIPE,
                      preexec_fn=os.setpgrp if background else None) as child:
    _, errors = child.communicate(timeout=6)
    sys.stderr.buffer.write(errors)
    while select.select([master], [], [], 0)[0]:
        sys.stdout.buffer.write(os.read(master, 8192))
    sys.exit(child.returncode)
