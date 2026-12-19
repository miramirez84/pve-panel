# eGeek integration candidate — 1.16.0-egeek.1

This development branch merges upstream 1.16.0 (6718c70) into the preserved eGeek 1.12.3 tree (5bf6cef). The preservation branch contains patches 0001–0018 exactly; its tree is 4f73513f3fd0130d99f88c64d5ec77743fe9230e.

The deployed panel has not been modified. This branch is an integration candidate, not a deployment or release approval. No image or release tag has been published.

Preserved features include Spanish/English customer pages, SSH keys, direct noVNC, private SMTP TLS server name, invitation emails, response nonces, anonymous session discovery, web publications and administrative unassignment. Upstream backups, LXC images, styling and custom branding are integrated. eGeek default favicons remain; custom branding can replace them.

## Operation guards

- Queued/running backups or restores prevent SSH changes, reassignment and Unassign.
- Restore rechecks assignment and exposure immediately before queuing; the VM remains in restoring state until success, or failed on error. Publications cannot be created/activated while that operation is active.
- Self-service restore is deliberately refused for VMs with a configured SSH user, installed managed keys, password policy, or managed-SSH audit history. A disk backup can reintroduce retired keys. Provider review is required; this candidate does not claim automatic SSH reconciliation after restore. Do not delete audit records to bypass this guard.
- Backup views, polling and the restore dialog are cleared on sign-out. Late backup responses are checked against the signed-in account.

## Validation scope

Local tests run against simulated Proxmox, disposable SQLite, local SMTP capture and Chromium. They do not prove real VM/LXC restore, production isolation or Docker/Linux behavior. No connection to the deployed infrastructure is part of validation. Windows uses an explicit PYTHON executable for guest-script unit tests.

Before deployment: build an isolated Linux/Docker image, validate the full suite and migration on a protected disposable database copy, review remaining operation races, and test recovery and network isolation in a dedicated lab. Coordinate any deployment independently.

## Local result — 2026-12-19

- Initial complete unit/API run: 198 tests, 191 passed. The seven failures were one favicon URL assertion and six missing Python launcher failures on Windows.
- After corrections: all 86 unit tests passed using explicit PYTHON; branding API 2/2 and the two new operation-guard API regressions passed. The original API behaviors, including VM/LXC restore, passed in the initial run. A complete combined run of the final tree remains for CI.
- All 43 browser tests passed across three isolated runs (12 + 15 + 16), covering every browser spec, including ES/EN, publications, backups, LXC, 2FA, passkeys, Windows updates and contrast across all five schemes in both modes.
- Staged diff whitespace check passed. No unresolved merge conflicts. Validation used Node 24 on Windows; Linux/Docker validation remains outstanding.
