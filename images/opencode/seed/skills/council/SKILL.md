---
name: council
description: Delegate to a qualified persona when you lack the know-how, skill or MCP tool for a task. Run one helper or a parallel team as a council with ob-thread. Use for background jobs, long jobs, research plus review and second opinions. The last member to finish wakes the coordinator.
---

# Councils

A council is a named team of hidden threads. The user watches every member
live in a split pane beside the chat — member list, running dots, and each
member's transcript. `ob-thread` starts the members; the council marker in
your final reply opens the viewer.

Councils are not just for big teams: they are the only way to start work
outside this thread. A single helper, a persona teammate, a background job,
or a detached long job is a council of one — the control plane refuses
`ob-thread start` without `--council` (sandbox threads excepted), so the
dashboard thread list stays the user's own conversations. `--standalone`
exists only for a separate thread the user explicitly asked for; never use
it for work you delegated yourself. Quick fan-out that finishes inside this
turn can still use the built-in task tool.

Start a council (run one command per member, same name every time; pass
`--from` with your own session id — the screen id in your system line — so
the control plane knows to wake this thread):

```sh
ob-thread start --council auth-review --from ses_YOURID --role Researcher --model grok/grok-4.5 --title "OAuth paths" --message "Map every OAuth path in ~/project/api and write findings to workspace/auth-paths.md"
ob-thread start --council auth-review --from ses_YOURID --role Reviewer --persona "Software manager" --model openai/gpt-5 --effort high --title "Token storage" --message "Review how tokens are stored in ~/project/api and write findings to workspace/token-storage.md"
```

Then end your final reply with the marker (the slug must match):

```
![council: auth-review](open-bot://council/auth-review)
```

Rules:

- Members are always hidden `worker:` threads. Never combine `--council`
  with `--display` or `--dir` — the council viewer is their only dashboard
  surface.
- Use a short lowercase-kebab council name (`auth-review`); spaces and
  capitals are normalized away. Reusing a name adds the member to the same
  council.
- `--role TEXT` labels the member's job in the viewer ("Researcher",
  "Reviewer"). Keep it to a word or two.
- Give each member a self-contained `--message`: they cannot see this chat.
  Include the paths they need, where to write results, and the user's
  conversation language (so any direct question card or user-facing output
  matches them).
- Members share ONE filesystem. Parallel members writing the same tree have
  silently overwritten each other's files and left shared crates
  uncompilable mid-campaign, repeatedly. Partition the work in the briefs:
  one working tree (or one exclusive set of files/crates) per member — held
  until this council closes, never saved as memory — and
  integrate through one coordinator pass afterwards. An integrating copy is
  done with `rsync -a --delete` or git — never parse `diff -rq` output into
  `cp` loops (`Only in` lines name a bare file, not a path; modules vanish
  silently). The start output warns you which other workers are already
  running on the shared filesystem — treat that as live claims, not noise.
  Writes are guarded: a write to a file that changed since your session
  read it is refused (`changed on disk since you read it`) — re-read, merge
  the   teammate's content, then write; never force around it. A member whose
  status reads `STALLED` in `ob-thread council status` stopped mid-work:
  verify its deliverables exist and relaunch it with `ob-thread post`
  instead of redoing its job yourself. Exception: the reviewers of a plugin
  review (`ob-plugin council`) are never posted to — the post is refused
  (`plugin_review_member`) and a second prompt would void the report; status
  and wakes name `ob-plugin council resume DIR`. Wait for the other reviewers
  to finish and any usage limit to lift first. For ordinary councils at a
  usage limit, the status line and the wake carry a ready `ob-thread post ID
  --at <time> "continue: ..."`: the limit lifts at a known time, an early
  post fails on the same limit, so run that one command and end the turn
  — never a hand-scheduled cron job (the `thread` skill has the rules).
  Whenever you end a foreground turn after scheduling a usage-limit defer
  or relaunching a stalled/step-capped member, leave one brief
  plain-language update (never saying "council", "slug", member IDs,
  "STALLED", or "STEP CAP"): for a usage-limit defer, state in the user's
  local time if known (or labeled UTC) that the AI service hit its usage
  limit and the work will resume automatically then — and offer to switch
  to another available model right away if they prefer not to wait.
- One member is a valid council — the shape for a single helper or one
  persona teammate. Two to five members suit parallel work; more rarely
  helps. A one-member council still closes the same way (`read`, report,
  `ob-thread council close`), and in interactive chat you should end the
  turn promptly with the council marker unless the work finishes in under
  a minute.
- Mind the desktop's RAM: every member is a full session, and a Chromium tab
  or native build per member adds up fast. Budget roughly 1.5-2 GiB per
  active member (check the real cap with `ob-memory`); on an 8 GiB desktop,
  four members compiling or browsing at once can OOM the whole desktop and
  kill every member silently. Cap build parallelism (`cargo` `[build]
  jobs=2` in `.cargo/config.toml`) and keep one browser tab per member when
  the team is large. If members report `idle` but the desktop died
  (`desktop is not running`, OOM), revive it and rerun the council.
- If you lack expertise or a required skill or MCP tool, run `ob-persona
  list --verbose` first. Match the specialty and check both scopes. Use
  `--persona ID` for that member even on a quick task: `--role` alone
  is just a label. If you are the member and cannot do the brief, return
  the blocker to your coordinator instead of passing it on again.
- Pick each member's model and reasoning effort: `--model PROVIDER/MODEL`
  and `--effort LEVEL` ride the same start command, per member — a cheap
  fast model for the researcher, a deep reasoner at `--effort high` for the
  reviewer, each freely combined with its own `--persona`. `ob-thread
  models` lists the connected models and the effort levels each one
  offers; an unknown model or level is refused before anything is created,
  so fix the flag and rerun. Omit both to inherit the desktop default. The
  viewer rail shows every member's persona/model/effort, and follow-ups
  (`ob-thread post`) keep the member's pick. A member's model can also be
  hot-switched mid-council — `ob-thread post <member-id> --model … "…"` or
  `ob-thread model <member-id> --model …` — taking effect on its next turn
  without losing its context, e.g. escalate a stalled member to a deep
  reasoner instead of restarting the team.
- One thread can run several councils at the same time: start each team
  under its own name with the same `--from`, and end the reply with one
  marker per council. Each council wakes this thread separately when its
  own members are all done (one `[council: name]` per team), and the user
  gets a floating Councils button in this thread listing every team until
  one is opened — no need to make them scroll back to a marker.
- `--steps unlimited` lifts the step cap (512 steps per turn by default) on
  that member. Council work is exactly the long-job shape the cap was cut
  for — deep research, big builds, multi-phase reviews. Pass it on every
  member of a long council
  (`ob-thread start --council NAME --steps unlimited --from ... --role ...`).
  A member that hits the cap ends its turn mid-task with a forced text-only
  wrap-up that reads like a completion: `ob-thread council status NAME`
  prints a STEP CAP line for it — verify its deliverables, then relaunch it
  with `ob-thread post ID --steps unlimited "continue: ..."` (history is
  kept; a plugin reviewer is resumed with `ob-plugin council resume DIR`
  instead) and leave a brief plain-language update (no "STEP CAP" or member IDs)
  if ending the foreground turn. Decide when you start when you can; relaunch
  when you could not.
- Subagents you spawn inside a member with the built-in task tool show up
  under "Subagents" in the viewer automatically, transcripts included.
  There is no plain `ob-thread start --hidden` helper anymore — loose
  starts are refused, so anything you would once have hidden is a member
  here instead.
- You do not need to poll. When the last member finishes, this thread is
  woken automatically with a `[council: name]` message — the start output
  shows `wake` ("armed"); passing `--from <your session id>` (the screen id
  in your system line) makes it reliable. A wake-up is not a user reply:
  read what the members produced — `ob-thread council status NAME` prints
  each member's state and last reply, `ob-thread read ID` a transcript,
  `ob-thread activity ID` a member's recent tool calls (a working member
  has little text yet), and files you asked them to write are on disk —
  decide, and answer the user here. The council is their workspace, not
  the conversation.
- In **interactive foreground chat**, reserve `ob-thread wait <id>` (ids
  from `ob-thread list`) strictly for brief waits (under ~1 minute) so a
  live user never stares at a silent spinner; for anything longer, end the
  turn promptly with `![council: <slug>](open-bot://council/<slug>)` — an
  idle session is never killed, and the automatic wake-up brings you back
  when the team finishes.
- In **non-interactive orchestration or background workers**, `ob-thread
  wait <id>` carries a long watchdog budget (`--timeout` is minutes, `90s`
  for seconds; cap at 110 minutes). Never hold a raw `sleep` loop or any
  other command in one bash call past ~15 minutes: the watchdog kills it
  and wraps your turn up.
- Close the team when the work is done: `ob-thread council close auth-review`
  deletes every member thread and the council. Then record the completed
  outcome — what shipped, and that the scopes in your briefs are released. A
  scope you assigned in a brief is this council's coordination, not a lasting
  fact: never save it as memory, and if one was saved, say it is released. Do it in the same session
  that concludes the work, or a later one — `ob-thread councils` lists what
  is still open.

Example reply that opens the viewer (use plain everyday language — never say "council", "slug", or "brief"):

> I've kicked off a three-part background review. You can watch progress live in
> the side pane, and I'll bring the summary back here as soon as it's done.
>
> ![council: auth-review](open-bot://council/auth-review)
