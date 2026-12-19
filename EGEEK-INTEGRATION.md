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

Tests run against simulated Proxmox, disposable SQLite, local SMTP capture and Chromium. GitHub-hosted Linux CI additionally builds and runs both Docker images and checks a synthetic migration. These tests do not prove real VM/LXC restore or production isolation. No connection to the deployed infrastructure is part of validation. Windows uses an explicit PYTHON executable for guest-script unit tests.

Before deployment: validate migration on a protected disposable copy of representative real data, review remaining operation races, and test real guest recovery and network isolation in a dedicated lab. Coordinate any deployment independently.

## Local result — 2026-12-19

- Initial complete unit/API run: 198 tests, 191 passed. The seven failures were one favicon URL assertion and six missing Python launcher failures on Windows.
- After corrections: all 86 unit tests passed using explicit PYTHON; branding API 2/2 and the two new operation-guard API regressions passed. The original API behaviors, including VM/LXC restore, passed in the initial run. The complete combined CI run is recorded below.
- All 43 browser tests passed across three isolated runs (12 + 15 + 16), covering every browser spec, including ES/EN, publications, backups, LXC, 2FA, passkeys, Windows updates and contrast across all five schemes in both modes.
- Staged diff whitespace check passed. No unresolved merge conflicts. Validation used Node 24 on Windows; Subsequent Linux/Docker validation is recorded below.

## Linux CI and Docker result — 2026-12-19

Validated code commit: a05cd00f37ca642a54562c9bab0ef3c52d3c16d7.
Successful complete run: https://github.com/miramirez84/pve-panel/actions/runs/50487793097

- Ubuntu 26.04.1 x64, runner image ubuntu-26.04 version 20261214.36.1.
- Node 22.24.0: unit/API 200/200 passed.
- Node 24.24.0: unit/API 200/200 passed.
- Playwright/Chromium: all 43 browser tests passed in one combined run.
- Docker: both the preserved 1.12.3 image and the candidate image built successfully. The runtime image remains node:22.23.4-bookworm-slim (Debian 12).
- Synthetic migration: existing account, assignment, public-key, publication and audit rows preserved, assigned_at derived from audit, new tables present, integrity/foreign-key checks passed, second initialization idempotent.
- Runtime smoke: both portals healthy, anonymous sessions/no-store, CSP/DENY, protected routes reject anonymous access, version and commit stamps match, non-root process. The container runs with no network, no host ports, read-only root, no capabilities and tmpfs data.
- Test images, volume and container are disposable and removed by the job. No image, release or deployment was published. No real credentials, production data or Proxmox connection are used.

Reproduce on a disposable Linux machine with Docker and Node: `node scripts/ci/validate-docker.mjs`. Full Git history is required for the preserved baseline commit. The script builds two images and removes only its task-owned resources.

The Linux/Docker and combined-CI pending items are now closed. Migration of representative real data and real guest restore/network-isolation behavior remain separate lab validation. This is not deployment authorization.
