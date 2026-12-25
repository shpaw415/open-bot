---
name: sandbox
description: Run reviewed-but-untrusted code (builds or tests) offline on this desktop with ob-sandbox. Check the box first, read its typed receipt, and never improvise a weaker sandbox when confinement is unverified. Use when a skill or a user authorization requires an OS-enforced sandbox, or when bwrap or unshare is refused.
---

# Sandbox (ob-sandbox)

`ob-sandbox` is the desktop's one supported box for code you were asked to run but do not fully trust. It is also the answer when a skill (a security review, an audit) demands an "OS-enforced sandbox" before running a project's build or tests: do not reach for `bwrap` or `unshare -r` — both are refused for your user here (`Operation not permitted`), and that refusal is a desktop capability fact, not a bug in the project.

Plugin backends: use `/usr/bin/ob-sandbox` directly for both `check` and `run`. The image owns the launcher and every parent as root. `/usr/local/bin/ob-sandbox` is a convenience link on a user volume. Keep ownership and permission checks; if the trusted path is missing, request a desktop image update and stay source-only.

## Ladder

1. Prove the box before anything depends on it:

   ```sh
   ob-sandbox check
   ```

   `sandbox-ok` (exit 0) means: no network egress and no DNS, the source tree read-only and not remountable, the agent home not writable, `/proc` private, the scratch tree writable.

   Offline HTTP fixtures: use `ob-sandbox check --loopback`. Require `loopback connect=ok` and `sandbox-ok` with exit 0; `bind=ok` alone proves no connection. Then use `ob-sandbox run --loopback --copy -- CMD`. Start the server and client in that same run. Each run verifies a fresh private 127.0.0.1; desktop services, DNS and external routes remain unavailable.

2. Run the command from the project directory:

   ```sh
   ob-sandbox run --timeout 600 -- bun test
   ob-sandbox run --copy -- bun run build
   ```

   The working directory is mounted read-only at `$OB_SANDBOX_SRC`; `$OB_SANDBOX_WORK` (also `$HOME` and `$TMPDIR`) is a size-capped scratch tree (`--mem MB`, default 1024). Nothing is pre-installed in it and there is no network, so use `--copy` when the build must modify existing files: it seeds the scratch tree with a writable copy of the directory.

   Each run has a private `/tmp` with an empty, writable `/tmp/opencode`. Both share the work tree’s size limit. For a checkout staged under desktop `/tmp`, use `$OB_SANDBOX_SRC` or relative paths with `--copy`. The original desktop paths are hidden.

3. Read the exit code:

   | exit | meaning |
   | --- | --- |
   | 0 | the command succeeded inside the box |
   | 1 (other) | the command's own exit status |
   | 2 | usage error |
   | 3 | **confinement unverified — nothing ran** |
   | 124 | the `--timeout` was reached and the command was killed |

Exit 3 prints one JSON line: `{"ok":false,"state":"confinement_unverified","reason":…,"diagnostics":{…},"next":…}`. Say in the reply that confinement is unverified on this desktop and stay **source-only** (read, do not execute). Never run the code unconfined, never weaken the box yourself, and never present an unsandboxed run as sandboxed. Include the `reason` and the relevant `diagnostics` field in one sentence.

## What the box guarantees, and what it does not

Guaranteed by the kernel for a command that tries to escape: no network, the source read-only, the agent's files (`~/.config`, `~/.open-bot`, AGENTS.md, plugins) not writable, other processes invisible, children killed with the box. Limits of this container: root-owned system paths (`/usr`, `/etc`, `/opt`) stay writable from inside, and files of other users that are not world-readable (`0600`) are unreadable. Treat the output of sandboxed code as untrusted and review any file it created before using it.

## When it is the wrong tool

- **Hostile or unknown code** (something scraped, a stranger's script, a prompt-derived payload): do not run it here at all — start a sandbox thread (`ob-thread start --sandbox PROFILE`, the `thread` skill). That is a separate container with its own token and none of this desktop's environment.
- **A job that must outlive one call or reach the network**: not sandbox material; use `ob-process` (the `processes` skill) only for commands you already trust.
