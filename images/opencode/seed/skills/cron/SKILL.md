---
name: cron
description: Schedule recurring or one-time tasks with ob-cron. Use when the user asks for reminders, periodic work, or scheduled jobs.
---

# Cron jobs

Use the `ob-cron` CLI to manage scheduled jobs. Jobs live in the control plane: they survive desktop restarts and wake the desktop when they fire. A prompt job runs in a temporary session; the result is copied into the job's thread and kept as a notification under **Automatisations** (Automations), and the temporary session is deleted once finished (or held up to 7 days if it pauses with `[ob-ask]` for a dashboard decision). A script job runs a shell command and posts its output to the thread the same way. A job with both runs the script first and adds that output to the prompt. An auto job runs the script and wakes the agent only when the output asks for it. Each run pushes into the same job thread; if that thread was deleted, the next run creates another and pushes there.

List jobs:

```sh
ob-cron list
```

Inspect a job's stored prompt/script (`list` hides the message and script):

```sh
ob-cron show JOB_ID
```

Add a job (exactly one of `--every`, `--cron`, `--at`, and at least one of `--message` or `--script`):

```sh
ob-cron add --name "daily-report" --message "Write today's report from the workspace notes" --cron "0 13 * * *"
ob-cron add --name "hourly-check" --message "Check the log and summarize changes" --every 3600 --model grok/grok-4.5 --persona plugin-creator
ob-cron add --name "disk" --script "df -h" --every 3600
ob-cron add --name "digest" --script "git -C /home/agent/workspace log -1 --oneline" --message "Summarize this and say if anything needs attention" --cron "0 13 * * *"
ob-cron add --name "guard" --script "bun /home/agent/workspace/check-plugin.ts" --message "Handle what the output lists" --run auto --cron "0 14 * * *"
ob-cron add --name "one-shot" --message "Review the PR and leave notes" --at 2026-12-01T15:00:00Z
```

How a job runs:

- `--message` alone is a prompt. The agent runs it in a temporary session.
- `--script` alone runs that shell command as you in `/home/agent/workspace`. Stdout and stderr are posted to the job thread. No agent runs.
- Both flags run the script first, add its output and exit code to the prompt, then the agent runs. Only the agent's result is posted.
- `--run auto` runs the script and wakes the agent only when a line of its output starts with `[cron-agent]`. The marker lines are stripped and the rest is added to the prompt. A silent run (no marker) costs nothing: nothing is posted and no agent runs. A script that fails to start, times out, or exits non-zero posts its output as an error instead. Prefer auto for watchdogs and guard jobs that usually have nothing to do.
- Use `--script` to launch an existing command or a typed program. Write new checks and filters in strict TypeScript and run them with `bun /home/agent/workspace/check.ts`. Keep the logic out of the shell command.

Optional run choice:

- `--model PROVIDER/MODEL` selects the model for the temporary session. Omit it to use the desktop default. List connected models with `ob-cron models`. Ignored for script-only jobs.
- `--persona ID` selects the personality that runs the job. Omit it, or pass `assistant`, for Assistant. List ids with `ob-persona list`. This does not change the job thread. Ignored for script-only jobs.

Change a job later. `--script` does not change the mode by itself; pass `--run`.

```sh
ob-cron set JOB_ID --model grok/grok-4.5 --persona plugin-creator
ob-cron set JOB_ID --run script --script "df -h"
ob-cron set JOB_ID --run both --script "df -h" --message "Say if the disk is nearly full"
ob-cron set JOB_ID --run auto --script "bun /home/agent/workspace/check.ts" --message "Handle what the output lists"
ob-cron set JOB_ID --clear-model --clear-persona
ob-cron set JOB_ID --clear-script --run prompt
```

Remove or fire now:

```sh
ob-cron remove JOB_ID
ob-cron run JOB_ID
```

Rules:

- Cron expressions are 5-field UTC (`minute hour day-of-month month day-of-week`), so `0 13 * * 1-5` is weekdays at 13:00 UTC.
- Before computing timestamps, verify the live UTC clock (`date -u`). For relative offsets ("in 20 minutes"), `date -u` alone is enough — never ask for a timezone on a relative reminder. For local clock times, never convert DST offsets mentally: use `TZ=<iana-zone> date -d 'YYYY-MM-DD HH:MM' -u` for one-shot future dates/times (so upcoming DST boundaries are exact) and `TZ=<iana-zone> date` for recurring schedules.
- Before creating a scheduled job:
  - Flag any unattended blocker up front (for example, an API slot without unattended automation enabled, or a site requiring interactive login/2FA) and explain how to set it up so the job succeeds.
  - If the job will perform an irreversible outbound or destructive action (emailing, posting, deleting, billing), confirm the concrete details (who, what, where) before creating the job and record that explicit authorization inside `--message`.
- When confirming a schedule to the user:
  - Lead naturally with their local time — **including the timezone name or abbreviation** (e.g., *"9:00 AM Eastern"*) whenever confirming a local-clock schedule, especially if recalled from memory so a traveling user can spot an outdated zone. For simple relative reminders ("in 20 minutes") when timezone is unknown, confirm relatively without asking for timezone. For simple relative or one-shot reminders, omit parenthetical UTC clutter so read-aloud stays natural; for **recurring** local-clock schedules, include UTC concisely in parentheses — and, if their timezone observes daylight saving time, note briefly that fixed UTC schedules do not auto-shift.
  - If their timezone is unknown and they gave a local clock time ("9am"), ask for their timezone first — and once learned, save it to personal memory (`openviking_remember`) so you don't ask again.
  - Tell them where results will appear: in the job's own thread with a notification under **Automations (Automatisations)** — use **Automatisations** directly in French — not back in this chat.
- `--every` is seconds, minimum 60.
- The message is the full prompt delivered at fire time; make it self-contained.
- The script runs on the desktop, not on the host. Keep it under a couple of minutes. Output posted to the thread is capped.
- The chosen model and personality apply only to the temporary run. The result copied into the job thread is the agent's own final answer, in full.
- When a message starts with `[cron: name]`:
  - Do the work in that temporary session and write a clean, self-contained update that makes sense cold hours or days later (never open with "Running cron job..." or "In this temporary session...").
  - **Website access.** If a site needs sign-in, stop that step and name the site. The owner can sign in through the VNC screen in a normal chat. Never run `ob-password` from a scheduled job or put credentials or verification codes in a job or decision card.
  - **No foreground interactive gates:** never emit screen handovers (`![screen]`), secret approval cards (`ob-secret`), councils, CLI `ob-ask`, or plain-text follow-up questions.
  - **When blocked or facing an unexpected action:** an irreversible action explicitly authorized in the job prompt may proceed at fire time. For a non-secret decision, missing info, or unexpected action only the user can unblock, end with a reply consisting **solely** of the `[ob-ask]{...}` JSON marker (no leading prose or markdown), if that guidance is appended to the `[cron: ...]` prompt (guard jobs omit it), so the user gets a 7-day dashboard decision card. If `[ob-ask]` guidance is not present or credentials/screen login are needed, stop cleanly and leave a self-contained plain-language note explaining what failed and how to unblock it in a normal chat.
  - For 2–8 distinct options use `"kind":"decision"`. The foreground CLI name `choice` is invalid in a cron marker. Keep progress separate from the final reply. For example, the entire final reply could be `[ob-ask]{"kind":"decision","title":"Missing report","question":"How should I proceed?","options":["Use yesterday’s report","Retry later","Skip today"]}`.
  - Do not create another thread; the result is copied to the job thread automatically and the user is notified under **Automations (Automatisations)**.
- Do not use system crontab, `at`, or background loops for scheduling — only `ob-cron`.
