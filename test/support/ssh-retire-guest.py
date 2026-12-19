"""Exercise the actual embedded guest program on temporary files only."""
import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
import types

payload = json.load(sys.stdin)
with tempfile.TemporaryDirectory() as temporary:
    root = Path(temporary)
    home = root / 'home'
    ssh = home / '.ssh'
    ssh.mkdir(parents=True)
    confdir = root / 'config'
    confdir.mkdir()
    backups = root / 'backups'
    auth = ssh / 'authorized_keys'
    other = ssh / 'authorized_keys2'
    conf = confdir / '90-pve-panel-customer.conf'
    admin = root / 'admin-authorized_keys'
    external = 'ssh-ed25519 EXTERNAL keep\n'
    managed = '# BEGIN PVE PANEL CUSTOMER KEYS\nssh-ed25519 CUSTOMER retire\n# END PVE PANEL CUSTOMER KEYS\n'
    auth.write_text(external + managed)
    other.write_text('ssh-ed25519 OTHER keep\n')
    admin.write_text('ssh-ed25519 ADMIN keep\n')
    conf.write_text('# previous restriction\n')
    scenario = payload['scenario']
    if scenario == 'malformed':
        auth.write_text(external + '# BEGIN PVE PANEL CUSTOMER KEYS\nmissing end\n')
    original = auth.read_text()
    sys.modules['pwd'] = types.SimpleNamespace(getpwnam=lambda _: types.SimpleNamespace(pw_dir=str(home), pw_uid=1000, pw_gid=1000))
    import os
    os.chown = lambda *_: None
    import subprocess
    calls = []

    def run(args, **_):
        calls.append(args)
        code = 0
        output = ''
        if args[0] == 'systemctl' and 'is-active' in args:
            code = 0 if (args[-1].endswith('.socket') == (scenario == 'socket')) else 3
        if '-t' in args and scenario == 'syntax':
            code = 1
        if args[0] == 'systemctl' and 'reload' in args and scenario == 'reload':
            code = 1
        if '-T' in args:
            output = 'passwordauthentication no\nkbdinteractiveauthentication no\n'
            if scenario == 'effective':
                output = 'passwordauthentication yes\nkbdinteractiveauthentication no\n'
        return types.SimpleNamespace(returncode=code, stdout=output, stderr='simulated failure' if code else '')

    subprocess.run = run
    script = payload['script'].replace('/root/pve-panel-access-backups', backups.as_posix()).replace('/etc/ssh/sshd_config.d/', confdir.as_posix() + '/').replace('/run/sshd', (root / 'run-sshd').as_posix())
    sys.stdin = io.StringIO(json.dumps({'action': 'revoke', 'user': 'customer'}))
    output = io.StringIO()
    result = None
    with contextlib.redirect_stdout(output):
        try:
            exec(compile(script, '<actual guest program>', 'exec'), {})
        except SystemExit as error:
            result = error.code
    assert other.read_text() == 'ssh-ed25519 OTHER keep\n'
    assert admin.read_text() == 'ssh-ed25519 ADMIN keep\n'
    if scenario in ('success', 'socket'):
        assert result == 0, result
        assert auth.read_text() == external
        assert json.loads(output.getvalue()) == {'ok': True, 'externalKeysRemain': True}
        backup = next(backups.iterdir())
        assert (backup / 'authorized_keys').read_text() == original
        assert (backup / 'authorized_keys2').read_text() == other.read_text()
        assert (backup / conf.name).read_text() == '# previous restriction\n'
        assert 'PasswordAuthentication no' in conf.read_text()
        if scenario == 'socket':
            assert (root / 'run-sshd').is_dir()
            assert not any('reload' in call for call in calls)
    else:
        assert result not in (None, 0), result
        assert auth.read_text() == original
        if scenario in ('malformed', 'syntax'):
            assert conf.read_text() == '# previous restriction\n'
        if scenario == 'malformed':
            assert calls == []
            assert not backups.exists()
    print(json.dumps({'scenario': scenario, 'passed': True}))
