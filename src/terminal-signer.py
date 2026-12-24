"""Sign ephemeral keys for one configured terminal enrollment over a Unix socket."""

import os
import re
import socketserver
import subprocess
import tempfile
import uuid
from pathlib import Path


class Signer(socketserver.StreamRequestHandler):
    def handle(self):
        self.request.settimeout(3)
        try:
            public_key = self.rfile.read(1025)
            if not re.fullmatch(rb"ssh-ed25519 [A-Za-z0-9+/=]{68}(?: [^\r\n]{0,256})?\n", public_key):
                return
            with tempfile.TemporaryDirectory(prefix="terminal-cert-") as work:
                key = Path(work) / "session.pub"
                key.write_bytes(public_key)
                subprocess.run(
                    ["ssh-keygen", "-q", "-s", os.environ["SIGNER_CA_KEY"], "-I", str(uuid.uuid4()),
                     "-n", os.environ["SIGNER_PRINCIPAL"], "-V", "-10s:+60s",
                     "-O", "clear", "-O", "permit-pty",
                     "-O", "source-address=" + os.environ["SIGNER_SOURCE"], str(key)],
                    check=True, timeout=3, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                )
                self.wfile.write(key.with_name("session-cert.pub").read_bytes())
        except (OSError, subprocess.SubprocessError):
            return


if __name__ == "__main__":
    socket_path = Path(os.environ["SIGNER_SOCKET"])
    socket_path.unlink(missing_ok=True)
    os.umask(0o117)
    with socketserver.UnixStreamServer(str(socket_path), Signer) as server:
        socket_path.chmod(0o660)
        os.umask(0o077)
        server.serve_forever()
