"""Open a PTY for a single SSH session using a short-lived OpenSSH certificate."""

import base64
import errno
import fcntl
import json
import os
import pty
import selectors
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import termios
import uuid
from pathlib import Path


def run_session(host, user, principal, signer, known_hosts, signer_type="key", mode="session"):
    with tempfile.TemporaryDirectory(prefix="egeek-terminal-") as work:
        key = str(Path(work) / "session")
        subprocess.run(
            ["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key],
            check=True, timeout=5,
        )
        if signer_type == "socket":
            with socket.socket(socket.AF_UNIX) as connection:
                connection.settimeout(5)
                connection.connect(signer)
                connection.sendall(Path(key + ".pub").read_bytes())
                connection.shutdown(socket.SHUT_WR)
                certificate = connection.makefile("rb").read(4097)
            if not certificate.startswith(b"ssh-ed25519-cert-v01@openssh.com ") or len(certificate) > 4096:
                raise RuntimeError("Terminal signer did not return a valid certificate")
            Path(key + "-cert.pub").write_bytes(certificate)
        else:
            subprocess.run(
                ["ssh-keygen", "-q", "-s", signer, "-I", str(uuid.uuid4()),
                 "-n", principal, "-V", "-10s:+60s", "-O", "clear", "-O", "permit-pty",
                 key + ".pub"],
                check=True, timeout=5,
            )
        command = [
            "ssh", "-F", "/dev/null", "-T" if mode == "probe" else "-tt", "-i", key,
            "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes",
            "-o", "StrictHostKeyChecking=yes", "-o", "GlobalKnownHostsFile=/dev/null",
            "-o", f"UserKnownHostsFile={known_hosts}", "-o", "UpdateHostKeys=no",
            "-o", "ClearAllForwardings=yes", "-o", "EscapeChar=none",
            "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=15",
            "-o", "ServerAliveCountMax=2", "-l", user, "--", host,
        ]
        if mode == "probe":
            result = subprocess.run(command + ["id -un"], check=True, timeout=12,
                                    capture_output=True, text=True)
            if result.stdout.strip() != user:
                raise RuntimeError("SSH did not authenticate the enrolled Linux user")
            return
        pid, master = pty.fork()
        if pid == 0:
            os.execvp(command[0], command)
        try:
            relay(master)
        finally:
            os.close(master)
            try:
                os.kill(pid, signal.SIGHUP)
            except ProcessLookupError:
                pass
            os.waitpid(pid, 0)


def relay(master):
    pending = b""
    with selectors.DefaultSelector() as selector:
        selector.register(master, selectors.EVENT_READ)
        selector.register(sys.stdin.fileno(), selectors.EVENT_READ)
        while True:
            for event, _ in selector.select():
                if event.fd == master:
                    try:
                        data = os.read(master, 16384)
                    except OSError as error:
                        if error.errno == errno.EIO:
                            return
                        raise
                    if not data:
                        return
                    sys.stdout.buffer.write(data)
                    sys.stdout.buffer.flush()
                    continue
                data = os.read(event.fd, 32768)
                if not data:
                    return
                lines = (pending + data).split(b"\n")
                pending = lines.pop()
                for line in lines:
                    message = json.loads(line)
                    if "input" in message:
                        payload = memoryview(base64.b64decode(message["input"], validate=True))
                        while payload:
                            payload = payload[os.write(master, payload):]
                    else:
                        size = struct.pack("HHHH", message["rows"], message["cols"], 0, 0)
                        fcntl.ioctl(master, termios.TIOCSWINSZ, size)


def stop(_signal, _frame):
    raise SystemExit(0)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, stop)
    run_session(*sys.argv[1:])
