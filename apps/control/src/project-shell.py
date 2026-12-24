"""Own the desktop PTY inside the desktop for the lifetime of docker exec -i."""

import errno
import os
import pty
import select
import signal
import struct
import sys
import termios
import time


def relay(master):
    # An eight-byte header gives the byte count, rows and columns. A zero
    # count means resize. Send raw terminal output in the other direction.
    header = struct.Struct("!IHH")
    incoming = bytearray()
    pending = bytearray()
    os.set_blocking(master, False)
    while True:
        readable, writable, _ = select.select([0, master], [master] if pending else [], [])
        if 0 in readable:
            chunk = os.read(0, 65536)
            if not chunk:
                return
            incoming.extend(chunk)
            while len(incoming) >= header.size:
                size, rows, cols = header.unpack_from(incoming)
                end = header.size + size
                if len(incoming) < end:
                    break
                if size:
                    pending.extend(incoming[header.size:end])
                else:
                    termios.tcsetwinsize(master, (rows, cols))
                del incoming[:end]
            # Keep reading stdin even when a foreground job won't take
            # input. Closing the tab must always be able to end the session.
            if len(pending) > 2 * 1024 * 1024:
                return
        if master in writable:
            del pending[:os.write(master, pending)]
        if master in readable:
            try:
                output = os.read(master, 65536)
            except OSError as error:
                if error.errno == errno.EIO:  # shell closed the slave
                    return
                raise
            if not output:
                return
            sys.stdout.buffer.write(output)
            sys.stdout.buffer.flush()


def hangup(master, pid):
    try:
        foreground = os.tcgetpgrp(master)
    except OSError:
        foreground = 0
    os.close(master)
    # A shell can ignore HUP. Give it time to shut down, then stop only its
    # foreground group and the shell itself. Leave detached jobs alone.
    # A direct CLI can own the foreground group itself. Keep its PID
    # reserved until the final wait below.
    for _ in range(20):
        if os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT):
            break
        time.sleep(0.025)
    if foreground > 0:
        try:
            if os.getsid(foreground) == pid:
                os.killpg(foreground, signal.SIGKILL)
        except ProcessLookupError:
            pass
    if not os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT):
        os.kill(pid, signal.SIGKILL)
    return os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])


pid, master = pty.fork()
if not pid:
    termios.tcsetwinsize(0, (int(sys.argv[1]), int(sys.argv[2])))
    os.execvp(sys.argv[3], sys.argv[3:])

try:
    relay(master)
finally:
    code = hangup(master, pid)
sys.exit(code)
