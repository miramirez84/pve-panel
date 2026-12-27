"""Reconcile the panel's terminal CA entry as the existing Linux login user."""
import json
import os
import pwd
import stat
import sys
import tempfile
from pathlib import Path


def main():
    request = json.loads(sys.stdin.read())
    host_key = Path("/etc/ssh/ssh_host_ed25519_key.pub").read_text().split()[:2]
    if host_key != request["hostKey"].split():
        raise ValueError("Host identity differs from the enrolled SSH host")
    user = pwd.getpwnam(request["user"])
    if not user.pw_uid or user.pw_shell.endswith(("/false", "/nologin")):
        raise ValueError("The enrollment requires a non-root interactive user")
    os.initgroups(user.pw_name, user.pw_gid)
    os.setgid(user.pw_gid)
    os.setuid(user.pw_uid)
    directory = Path(user.pw_dir) / ".ssh"
    directory.mkdir(mode=0o700, exist_ok=True)
    if directory.is_symlink() or directory.stat().st_uid != user.pw_uid:
        raise ValueError("Unexpected SSH directory owner")
    path = directory / "authorized_keys"
    if path.is_symlink() or (path.exists() and
            (not stat.S_ISREG(path.stat().st_mode) or path.stat().st_uid != user.pw_uid)):
        raise ValueError("Unexpected authorized_keys file")
    before = path.read_bytes() if path.exists() else b""
    entry = request["entry"].encode("ascii")
    matches = [line for line in before.splitlines() if line.endswith(b" " + request["marker"].encode("ascii"))]
    if any(line != entry for line in matches) or len(matches) > 1:
        raise ValueError("Existing enrollment entry requires review")
    if request["enable"]:
        after = before if matches else before + (b"\n" if before and not before.endswith(b"\n") else b"") + entry + b"\n"
    else:
        after = b"".join(line for line in before.splitlines(keepends=True) if line.rstrip(b"\r\n") != entry)
    if after != before:
        if path.exists():
            with tempfile.NamedTemporaryFile(prefix="authorized_keys.before-terminal-", dir=directory, delete=False) as backup:
                backup.write(before)
        with tempfile.NamedTemporaryFile(prefix=".terminal-", dir=directory, delete=False) as staged:
            staged.write(after)
        try:
            if (path.read_bytes() if path.exists() else b"") != before:
                raise ValueError("authorized_keys changed during enrollment")
            os.replace(staged.name, path)
        finally:
            Path(staged.name).unlink(missing_ok=True)
    if request["enable"] != (entry in path.read_bytes().splitlines() if path.exists() else False):
        raise ValueError("Could not verify terminal authorization")
    print('{"ok":true}')


if __name__ == "__main__":
    main()
