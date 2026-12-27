# eGeek Linux Terminal pilot 8

Reconstructed from the original source layers preserved during the VM124 pilot, on top of `baa5a5743c54c51fa9b74f206e2202e4c92bcce0` (eGeek 1.16.0). The final interface version is `20261222-terminal-9`. The operator reported successful interactive testing of VM216.

The original preview and first pilot Dockerfiles are retained here as historical layer recipes. The root Dockerfile builds the complete candidate directly, including Python 3, OpenSSH and the locked xterm dependencies. The package version is stamped with the final pilot version so CI identifies the candidate correctly.

```sh
docker build --build-arg APP_VERSION=1.16.0-egeek.1-terminal-pilot.8 --build-arg GIT_SHA=$(git rev-parse HEAD) -t pve-panel-egeek:1.16.0-egeek.1-terminal-pilot.8 .
```

The terminal is disabled by default. For an isolated enrollment, the panel requires `TERMINAL_TARGETS` (path to a JSON map keyed by numeric VMID), `TERMINAL_ORIGIN` (exact HTTPS origin), and `TERMINAL_REQUIRE_SIGNER=true`. Each enrollment supplies `owner` (account ID), `host` (IP), `user` (non-root SSH user), `principal`, `signerSocket` and `knownHosts` (absolute paths). Configure the signer separately with `SIGNER_CA_KEY`, `SIGNER_PRINCIPAL`, `SIGNER_SOURCE` and `SIGNER_SOCKET`. The signer alone holds the CA private key. The enrolled guest must trust the relevant CA and principal, and the SSH host key must be verified independently. Enrollments, credentials, CA keys and known-hosts files are environment-specific and excluded from this repository.

CI runs against disposable mock Proxmox and SQLite data and an isolated Docker runtime. No production service or VM is contacted by the tests. Live SSH enrollment and operation remain environment-specific.

For assignment-time setup and validation, see [Automatic Linux terminal enrollment](automatic-enrollment.md).
