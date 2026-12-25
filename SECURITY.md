# Security Policy

## Reporting a vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately via **GitHub Security Advisories**
(`https://github.com/shpaw415/open-bot/security/advisories/new`) with:

- A clear description of the issue and affected component (control plane,
  desktop container, sandbox container, plugin runtime, or marketplace).
- Reproduction steps or a proof of concept.
- Any known impact or suggested mitigation.

## Security model and boundaries

- **Control plane & Docker socket:** The control plane mounts
  `/var/run/docker.sock` to start and manage per-user desktop, OpenViking, and
  sandbox containers. Treat the Docker host and admin account accordingly.
- **Per-user isolation:** Each user runs in their own desktop and OpenViking
  containers with dedicated volumes. Within a user's desktop, threads get
  separate screens (`Xvfb`/noVNC) while sharing that user's filesystem.
- **Untrusted tasks:** Use **Sandbox threads** for untrusted prompts; they run
  in a minimal disposable container without `sudo`, host CLIs, Chromium, or
  OpenViking.
- **Authentication:** On new installations, request a single-use password for
  `admin@localhost` from a private interactive terminal with
  `docker exec -it open-bot bun scripts/admin-bootstrap.ts`. It expires in
  15 minutes. A restricted 15-minute setup session lets you set your own
  password. Reissuing revokes any unfinished setup session. Setup and
  startup logs omit credentials.
  Accounts support opt-in **two-factor authentication** (TOTP authenticator
  codes, WebAuthn passkeys bound to the deployment hostname, and one-time
  recovery codes).
- **HTTPS & cookies:** Production deployments should sit behind an HTTPS
  reverse proxy with `OPEN_BOT_PUBLIC_URL=https://...` and `COOKIE_SECURE=1`.
  Plain HTTP (`COOKIE_SECURE=0`) should remain bound to loopback (`127.0.0.1`)
  or a trusted private network.
- **Secrets & watchdog:** Protected credentials stored via `ob-secret` stay
  out of model prompts and thread logs, and the built-in security watchdog
  redacts secret patterns across agent outputs and recordings.
- **Plugins:** Marketplace releases pass automated security and privacy checks;
  local installs (`ob-plugin install --path`) bypass marketplace review and
  should only be used with code you trust.
