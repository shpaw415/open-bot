---
name: processes
description: Start, watch, and stop background processes with ob-process so the dashboard can monitor and stop them. Use for servers, watchers, tunnels, long builds, or any job meant to outlive one bash call; plain foreground commands stay in bash. Triggers - background process, keep it running, dev server, daemon, long job, "ob-process".
---

`ob-process` starts background jobs on this desktop and registers them so the
dashboard Processus view (and any thread here) can watch them — CPU, RAM,
uptime — and stop them.

## Commands

```sh
ob-process start --name webapp --session SESSION -- npm run dev
ob-process start --name watch --session SESSION -- make watch
ob-process start --name api --session SESSION --env PORT=8080 --env NODE_ENV=development -- bun server.ts
ob-process list
ob-process list --json
ob-process log p-1a2b3c4d --tail 100
ob-process wait p-1a2b3c4d --timeout 120
ob-process stop p-1a2b3c4d --grace 10
ob-process history --name webapp --json
ob-process lost --session SESSION --json
ob-process relaunch p-1a2b3c4d
ob-process kill p-1a2b3c4d
```

## Rules

- Anything meant to outlive the current bash call (dev servers, watchers,
  crawlers, converters, tunnels) goes through `ob-process start` — never
  `cmd &` or `nohup`. A job started outside ob-process is invisible to the
  user and to every other thread on this desktop.
- `--name` is a short slug (letters, digits, dot, dash, underscore; defaults
  to the command name). `--session SESSION` (the session id in your system
  line) files the job under this thread — pass it on every job you start.
  It shows on the dashboard, and it is what lets a coordinator find the
  job: `ob-thread council status` and `ob-thread wait` name the registered
  jobs a stalled or step-cut member still owns by that attribution, and
  after a desktop restart the thread's notice names the jobs of THIS thread
  that died, each with the command that resumes it, while `ob-process lost
  --session SESSION` lists them. A job started without it belongs to no
  thread: it can be counted, never collected — `ob-process lost` lists it,
  no notice does.
- `--env KEY=VALUE` (repeatable, also `--env=KEY=VALUE`) gives the job its
  own environment variables — no wrapper script that exports them and then
  `exec`s the command. The value is passed as is (spaces, quotes, `$`, `*`,
  `=` and an empty value included — never split or expanded by the shell).
  A bad entry is refused before anything starts, naming the entry (never
  its value): no `=`, a key that is not letters, digits and underscores
  (not starting with a digit), more than 64 entries, a value over 8192
  bytes, or a reserved name (`OB_PREVIEW_SESSION`, `OB_SCREEN_SESSION`,
  `OB_RELAUNCH_OF`, `OB_SESSION` — other sessions' cleanup and `relaunch`
  read those). With `--env`, the command name cannot contain `=`.
- Use `--env` for configuration only. The same user can read the values
  on disk in the registry and finished records. For secrets, have the
  job fetch a key with `ob-api-key <provider>` and pipe it to the tool's
  stdin inside the job. The runner reads stdin from `/dev/null`.
  Never print keys or put them in arguments.
- `list`, `lost` and `history` omit the assignments. `history --json` gives
  `envNames`. For jobs with `--env`, restart notices omit the last log
  line and startup errors point to the log without quoting its contents.
- The command's output is captured to a log. Read it with
  `ob-process log ID --tail N` while the job runs and after it dies — the
  log survives the process.
- `ob-process list` drops jobs that already exited and prints the live ones
  with CPU, memory, and uptime (`--json` for a machine-readable line).
- A finished finite job keeps its exit status: `ob-process wait ID
  --timeout SEC` blocks (one JSON line: `{id, running, state, exitCode,
  waitedSeconds, timeout}`) instead of polling `log` in a loop, and
  `ob-process history [--name NAME] [--json]` lists completed jobs, newest
  first. `wait` never guesses — an unknown id fails; a pre-capture job
  answers `exited` with a null status.
- `stop ID [--grace SEC]` is the cleanup-aware stop: TERM the group, give
  the job's own disposal a bounded grace (default 10 s), escalate to KILL
  only if something is still alive, and report which outcome landed
  (`{stopped, escalated, exitCode, signal}`). Prefer it over `kill` when
  the job owns files or sockets that need an orderly close.
- A desktop restart kills every job. Afterwards `ob-process lost
  [--session SESSION] [--json]` lists the jobs that died with it and that
  nobody has relaunched, with no exit status and a last log phase when
  available. `ob-process relaunch ID` re-runs the exact command as a NEW
  job in its original directory with the same `--env` assignments and
  records `relaunchOf`. Other variables come from the current environment.
  `relaunch` also re-runs a job that finished, was stopped or was killed
  (exit 0 when it did); a job already relaunched is refused with
  `already_relaunched` unless you pass `--force`. Its refusals are typed:
  `still_registered` (still running — stop it first), `already_relaunched`
  (unless `--force`), `not_found` (never started here, or its record is a
  week old), `no_launch_record` (started before this image kept one),
  `cwd_missing`, `start_failed`.
  `wait` on a job the restart killed answers `state: "lost"`, never
  `exitCode: 0`. A receipt file a killed phase wrote just before the
  restart may be empty or partial: verify the phase's real output (hashes,
  sizes), not only that a receipt exists. `log` strips NUL bytes from
  binary output and says so on stderr. Jobs started before this image
  leave no tombstone: after an update, a job that vanished reads as an
  ordinary exit.
- `kill` stops the whole process group (TERM first, KILL after 5 s). Only
  ids from `ob-process list` are accepted — never guess or kill pids you did
  not start.
- Screen and agent infrastructure (opencode, Xvfb, x11vnc, websockify, ttyd)
  is refused — those are not managed processes.
- Foreground commands that finish inside one bash call stay plain bash; do
  not wrap them.
