# Automatic Linux terminal enrollment

In **Administration → Servers**, enter the SSH user, select the **Linux terminal** checkbox next to **Unassign** (in the actions column for an unassigned VPS) and assign the VPS to the customer. The assignment and the enrollment request are saved together. Refresh the list to see the enrollment state. Retry is available if enrollment or revocation fails. The customer sees **Terminal Linux** after the SSH probe succeeds.

## Lab setup

1. Prepare a disposable Linux QEMU VPS with OpenSSH, Python 3, QEMU Guest Agent and an existing non-root login account. Verify the guest's SSH host key through a trusted channel and verify that the panel can reach TCP 22 over a private route or lab tunnel.
2. Run a separate SSH certificate signer for this enrollment with its own CA, principal and allowed source. Give the panel access to its Unix socket and public configuration. Keep the CA private key exclusively in the signer.
3. Set `TERMINAL_ORIGIN` to the exact customer portal origin. Set `TERMINAL_ENROLLMENTS` to a read-only JSON file with one object per approved VMID. Each object contains `host` (target IPv4), `source` (IPv4 as seen by the guest), `principal`, `caPublicKey`, `hostKey`, `signerSocket` and `knownHosts`. Use absolute paths and write the public keys as type and key, without comments. The known-hosts file must contain the pinned entry for the target IP. Keep all environment-specific files outside Git.
4. Use a Proxmox token that can read the test VPS and execute the guest-agent operations on that VPS. Verify TLS and use a fresh SQLite database with fictional accounts. The existing manual `TERMINAL_TARGETS` configuration can coexist for different VMIDs.

The worker verifies the host key through QEMU Guest Agent, installs the enrollment-specific authorization without replacing personal keys and verifies that the certificate opens the expected account. Disabling the option closes active sessions and blocks new ones. The worker removes the managed entry and retires the principal. Provision a new principal for a subsequent enrollment. While the managed authorization exists, the panel guards ownership changes and the affected restore, unassign and deletion paths.

Preparing the private route, approving the target and provisioning the signer are operator tasks. Enrollment starts when the VPS is assigned through Administration.

## Verification

The Docker test uses a real OpenSSH server, a separate signer, fictional accounts and a simulated Proxmox API:

```sh
docker build -f test/docker/Dockerfile.terminal-enrollment -t terminal-enrollment-test .
docker run --rm --network none -e EGEEK_DISPOSABLE_ENROLLMENT_TEST=1 terminal-enrollment-test node --disable-warning=ExperimentalWarning test/docker/terminal-enrollment.mjs
```

The lab also verified the full flow using an isolated local panel, the actual Proxmox API and a disposable Linux VM on Ares. The customer opened a shell as the assigned account, disabling the feature closed the shell and a subsequent connection was rejected.
