---
name: processes
description: Start, watch, and stop background processes with ob-process so the dashboard can monitor and stop them. Use for servers, watchers, tunnels, long builds, or any job meant to outlive one bash call; plain foreground commands stay in bash. Triggers - background process, keep it running, dev server, daemon, long job, "ob-process".
---

`ob-process` starts background jobs on this desktop and registers them so the
dashboard Processus view (and any thread here) can watch them — CPU, RAM,
uptime — and stop them.

## Commands

```sh
ob-process start --name webapp -- npm run dev
ob-process start --name watch --session SESSION -- make watch
ob-process list
ob-process list --json
ob-process log p-1a2b3c4d --tail 100
ob-process wait p-1a2b3c4d --timeout 120
ob-process stop p-1a2b3c4d --grace 10
ob-process history --name webapp --json
ob-process relaunch p-1a2b3c4d
ob-process kill p-1a2b3c4d
```

## Rules

- Anything meant to outlive the current bash call (dev servers, watchers,
  crawlers, converters, tunnels) goes through `ob-process start` — never
  `cmd &` or `nohup`. A job started outside ob-process is invisible to the
  user and to every other thread on this desktop.
- `--name` is a short slug (letters, digits, dot, dash, underscore; defaults
  to the command name). `--session` (the screen id in your system line) is
  optional attribution shown on the dashboard — pass it: after a desktop
  restart, the thread's `[screen]` notice names the lost jobs by it.
- The command's output is captured to a log. Read it with
  `ob-process log ID --tail N` while the job runs and after it dies — the
  log survives the process. `log` prints text only: NUL bytes and control
  characters are stripped (one `⚠ NUL bytes stripped` warning on stderr,
  never a binary-file refusal) and lines are capped at 2000 characters.
- `ob-process list` drops jobs that already exited and prints the live ones
  with CPU, memory, and uptime (`--json` for a machine-readable line, each
  row carrying `state: "running"`).
- A finished finite job keeps its exit status: `ob-process wait ID
  --timeout SEC` blocks (one JSON line: `{id, running, state, exitCode,
  waitedSeconds, timeout}`) instead of polling `log` in a loop, and
  `ob-process history [--name NAME] [--json]` lists completed jobs, newest
  first. `wait` never guesses — an unknown id fails; a pre-capture job
  answers `exited` with a null status.
- A desktop restart (image update, recycle, crash, sleep/wake) kills every
  job. The job then stays in `ob-process list` as **lost** — `state:
  "lost"`, `killedBy: "desktop_restart"`, exit status unknown, with its
  last log line as `lastPhase` — instead of vanishing, and `history` keeps
  the tombstone. `wait` answers `state: "lost"`, never a clean exit and
  never 0. Re-run one with `ob-process relaunch ID`: the same command in
  the same working directory, as a new job whose receipt carries
  `relaunchOf`. A running job is refused (`still_running`); so is a legacy
  command that may have been cut. A job that finished *before* the restart
  keeps its real exit status.
- A hard restart loses the page cache: files written just before the kill
  can land at 0 bytes and a partially written receipt can read as success.
  After a restart, verify each phase's output or log hash before trusting
  its receipt, and relaunch only the interrupted phase.
- `stop ID [--grace SEC]` is the cleanup-aware stop: TERM the group, give
  the job's own disposal a bounded grace (default 10 s), escalate to KILL
  only if something is still alive, and report which outcome landed
  (`{stopped, escalated, exitCode, signal}`). Prefer it over `kill` when
  the job owns files or sockets that need an orderly close.
- `kill` stops the whole process group (TERM first, KILL after 5 s). Only
  ids from `ob-process list` are accepted — never guess or kill pids you did
  not start.
- Screen and agent infrastructure (opencode, Xvfb, x11vnc, websockify, ttyd)
  is refused — those are not managed processes.
- Foreground commands that finish inside one bash call stay plain bash; do
  not wrap them.
