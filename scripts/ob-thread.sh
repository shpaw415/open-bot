#!/bin/sh
# ob-thread — start a new thread from inside the desktop container.
# Talks to the open-bot control plane; never prints the auth token.
# Council members are hidden from the thread list and media vault.
set -eu

BASE="${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}"
TOKEN="${OPEN_BOT_LLM_TOKEN:?OPEN_BOT_LLM_TOKEN is not set}"

usage() {
  cat >&2 <<'EOF'
Usage:
  ob-thread start [--title TEXT] [--persona NAME] [--model PROVIDER/MODEL] [--effort LEVEL] [--display] [--hidden] [--dir NAME] [--council NAME] [--role TEXT] [--from SESSION_ID] [--steps unlimited] [--message TEXT] [--sandbox PROFILE] [--copy-in PATH]... [--standalone [--no-wake]]
  ob-thread sandbox-profiles
  ob-thread sandbox-export SANDBOX_ID
  ob-thread models
  ob-thread list
  ob-thread read ID [N]
  ob-thread activity ID [N] [--json]
  ob-thread wait ID [--timeout MIN|Nm|Ns]
  ob-thread screen ID [--ensure [--wait SEC]] [--release]
  ob-thread dirs
  ob-thread councils
  ob-thread council status NAME
  ob-thread council close NAME [--force]
  ob-thread delete ID [ID...] | --all
  ob-thread stop ID
  ob-thread post ID [--model PROVIDER/MODEL|default] [--effort LEVEL|default] [--steps unlimited|default] [--at TIME] TEXT
  ob-thread post ID --scheduled
  ob-thread parent ID
  ob-thread detach ID
  ob-thread notify-parent ID TEXT
  ob-thread relay HANDLE TEXT
  ob-thread model ID [--model PROVIDER/MODEL|default] [--effort LEVEL|default] [--steps unlimited|default]

start creates a thread. Council-first rule: work you start yourself —
helpers, background jobs, persona teammates, detached long jobs — runs as
council members (--council NAME; a one-member council is fine), so the
dashboard thread list stays the user's own conversations and every team is
watchable and closable in one pane. A start with none of --council,
--sandbox, or --standalone is refused here and by the control plane.
--standalone is the user-asked bypass below. Use --display to show a standalone
thread on the dashboard. A persona or folder implies visibility by default.
--message TEXT posts an initial prompt into the thread right after creating
it.

Use --sandbox PROFILE only for a user-requested sandbox thread. It isolates
UNTRUSTED prompts (text pasted from the web, a stranger's instructions, an
unvetted document): only the profile's skills/MCP servers/tools exist there,
it starts from an empty /workspace, and it cannot reach this desktop, its
files, keys, memory, or other threads. Built-in profiles: locked (no bash,
no network) and code (bash, no network); `ob-thread sandbox-profiles` lists
the user's custom ones. Sandbox threads are visible by default and expire
after the profile's TTL — deleting the thread destroys the container.
--copy-in PATH (repeatable) copies a desktop file/folder into the sandbox
workspace first; results come back only through `ob-thread read` or an
explicit `ob-thread sandbox-export SANDBOX_ID` (lands in
~/workspace/sandbox-<id>/). --sandbox refuses --council/--dir/--from/
--steps/--effort, and --model takes chat/small (instance models) or
PROVIDER/MODEL (openai, xai, openrouter, google — brokered with the
user's vault key, which never enters the container).
A sandbox thread gets no delegation wake: use `ob-thread wait` + `read`.

--dir NAME (or --topic NAME) files the new visible thread into a dashboard
folder, creating the folder if it does not exist. Folders only exist on the
dashboard, so --dir implies a visible thread and cannot be combined with
--hidden. Run `ob-thread dirs` first to reuse an existing folder name.

If your persona fits the task, do it here. Before delegating, check
`ob-persona list --verbose` and choose a different qualified roster ID.
Use --council NAME --persona ID --from SESSION_ID even for one helper or
a whole task. Check the matched persona in the output.

--standalone starts a loose thread outside any council. Use it ONLY when the
user explicitly asked for a separate or new thread (typically with
--display, optionally --dir) — never for work you delegated on your own
initiative, and never to work around a council refusal.

--council NAME adds the thread to a council (an agent team). Council members
are always hidden worker: threads; the user watches them in the dashboard
council viewer, so never combine --council with --display or --dir. Use a
short lowercase-kebab name (auth-review). --role TEXT labels the member's
job in the viewer rail ("Reviewer"). After starting the members, end your
reply with ![council: NAME](open-bot://council/NAME) so the viewer opens.
One thread can run several councils at once — start each team under its own
name (same --from) and put one marker per council in the reply; the user
also gets a floating Councils button in the thread listing every team.
Each council wakes you separately when its own members are all done.

--model PROVIDER/MODEL picks the model this thread runs on, and --effort
LEVEL its reasoning effort (the model's variant names — `ob-thread models`
lists connected models with their levels). Both are per-thread: on a
council, give each member its own pick (a cheap fast model for the
researcher, a deep reasoner at high effort for the reviewer) and combine
freely with --persona. Omit them to inherit the desktop default model and
saved effort. An unknown model or a level the model does not offer is
refused before anything is created. Follow-ups (`ob-thread post`) keep the
same pick unless the post itself carries new --model/--effort flags (see
`ob-thread model` below), and the council viewer shows each member's
persona/model/effort.

models lists the connected models and the effort levels each one offers.

--from SESSION_ID (on councils and persona teammates) records which thread
the control plane should wake when the work finishes: pass your own session
id — the screen id in your system line. Without it the control plane guesses
the one busy chat; the start output tells you whether the wake is armed
("wake"). When the team finishes you get a [council: NAME] or [teammate]
message here — read the results and report; it is not a user reply.

--standalone --no-wake skips the automatic relay to the original chat.
Omit --from. Use parent ID to see the current coordinator, even for a
visible thread. detach ID stops future wakes from a standalone thread.
Its work continues and pending questions stay in that thread and the inbox.

--steps unlimited removes the agent step cap for this thread. Every agent
run stops after 512 steps by default (the user can change that limit in
Config); a job cut there ends mid-task with a forced text-only wrap-up.
Pass --steps unlimited on jobs you expect to run long — big builds, deep
research, multi-phase council members. The cap is per turn and can be
changed later on a live member: `ob-thread post ID --steps unlimited TEXT`
relaunches a cut member without the cap, `ob-thread model ID --steps
unlimited` switches it without posting, and `--steps default` returns it to
the capped agent. `ob-thread model ID` and `ob-thread council status` show
the cap each member runs under (`steps: N` or `steps: unlimited`).

list shows the hidden threads created through this tool.

read ID [N] prints the last N text messages (default 6) of a thread you
manage (same scope as stop): role and text per message. Use it to read
what a council member or teammate wrote — one cheap call instead of the
council pane. The session-start memory/profile/skills injection, other
synthetic or ignored text, compaction summaries, and tool-only entries
are skipped; a footnote says how many, and points at `activity` when the
recent work was all tool calls.

activity ID [N] prints what the thread has been DOING: one line per tool
call of its newest N raw messages (default 40) — time, tool, status,
title, duration, and up to three touched paths — with text messages as
160-character leads, oldest first:
  14:03:20 read completed src/index.ts (12ms) [src/index.ts]
  14:03:21 bash error bun test (3000ms)  ! exit code 1
A teammate that is busy reads as "nothing new" through `read` when its
recent messages are all tool calls; activity shows that progress. The
last line counts what was skipped (synthetic/ignored text parts,
summaries, tool-only messages) and the rows cut by the 40-row cap.
--json prints the raw object.

screen ID shows the latest control-plane provisioning receipt (not a continuous
liveness probe). screen ID --ensure requests safe allocation/recovery through
the shared allocator; capacity or user-held failures never take another screen.
--wait SEC blocks that long for capacity to free (one call instead of
hammering manual --ensure). --release yields your own unused screen (processes
stop, thread data kept) so another thread can allocate; it refuses held or
foreign screens.

wait blocks until a thread you manage (same scope as stop) finishes its
current turn, polling every few seconds — the supported way to wait on a
teammate or council member from inside your own turn. --timeout is
MINUTES (#164): a bare number counts minutes (default 60, maximum 110,
which stays under the stuck-command watchdog budget this command is
recognized by) and so does an explicit Nm; Ns counts seconds
(--timeout 90s). Mind the difference with the sibling
`screen ID --ensure --wait SEC`, which is seconds. The unit is spelled
out on stderr when the wait starts, and every JSON line carries
timeoutMinutes, timeoutSeconds, and deadlineAt. It prints one
JSON line with the final state and exits 0 whether the thread went idle or
the timeout hit ("timeout": true tells them apart); transient control-plane
hiccups are tolerated. An unverified wait returns running:null, state:unknown
and exits nonzero, including when its deadline expires during an outage.
Prefer this over raw sleep loops — a plain command
held past ~15 minutes gets killed as stuck.

dirs lists the dashboard thread folders.

councils lists the councils and their member counts.

council status NAME prints each member's live idle/busy state and the tail
of its last reply — one call to read what the team produced after a wake-up.
Each member's bracket ends with the step cap it runs under (steps: N or
steps: unlimited). A member whose last turn reached the cap gets a STEP CAP
line: that final reply is opencode's forced wrap-up, not a completion
receipt — verify its deliverables and relaunch it with `ob-thread post ID
--steps unlimited "continue: ..."`. A stalled or step-cut member also lists
the background jobs it still owns (ob-process), when the desktop answers.
A plugin review council (`ob-plugin council`) is the exception: its reviewers
are never posted to (refused, and a second prompt voids the report), so its
STALLED, STEP CAP and NEVER STARTED lines name `ob-plugin council resume DIR`.

council close NAME deletes every member thread of the council and removes
it. Run it when the team's work is done. Close refuses while a member is
still running; --force closes anyway.

delete removes hidden threads by id (as shown by list). --all removes every
hidden agent thread. The server refuses anything that is not a hidden agent
thread — visible dashboard threads and cron jobs come back as skipped with
a reason.

stop aborts the current run of a thread you manage: your hidden worker:
threads and persona teammates. Use it to pull the brake on a delegation that
went sideways — the thread stays, only the running turn ends. The server
refuses plain user chats and cron jobs.

post sends a follow-up message into a thread you manage (same scope as
stop) — a correction, extra context, or a wrap-up instruction. The teammate
sees it as a new prompt. The model flags go before the text (use `--` when
the text itself starts with a flag). --steps unlimited|default switches the
step cap for this turn and the later ones: `--steps unlimited` runs the
member without a cap, `--steps default` back on the capped agent.

post --at TIME defers the message instead of sending it now: nothing is
posted until TIME, then it is delivered exactly as a post typed then would
be (same persona and screen line, same model). Use it to relaunch a member
that stalled on a provider usage limit — post before the limit lifts and
the same error answers. TIME is ISO 8601 with Z or an offset
(2026-12-08T07:25:00Z), "YYYY-MM-DD HH:MM:SS" for UTC, or +30m / +2h from
now; at least 30 s ahead, at most 30 days. A member holds ONE deferred
post: a second --at replaces the first (the receipt says replaced: true),
and `ob-thread post ID --scheduled` prints the pending one or `none`.
At TIME the job sends nothing, and is spent, when the member's session is
gone, its council was closed, it is already running, or it started a newer
turn after you scheduled — someone resumed it first. Either way its
coordinator gets one [council: ...] notice. Cancel with `ob-cron remove
JOBID` (the id from the receipt or --scheduled). --at cannot carry
--model/--effort/--steps: switch the pick first with `ob-thread model ID
--model PROVIDER/MODEL` or `--steps unlimited`; it applies to the deferred
prompt.

relay delivers TEXT to the one ordinary dashboard chat named by an expiring
relay HANDLE. The user mints that handle from the target chat's dashboard
menu; it can prompt only that chat, cannot read it or reach any other chat,
and is consumed by successful delivery. Use a handle only for the exact
voice/user-authorized delivery it was handed to you for. A retry with the
same handle and same text is deduplicated.

A thread's model can be hot-switched at any time — the model is picked per
turn, so the change applies from the thread's next turn and a turn already
running finishes on its own model. History and context are preserved; never
recreate a thread just to change its model. Two ways to switch:

- `ob-thread post ID --model P/M [--effort LEVEL] [--steps unlimited|default]
  TEXT` switches and sends the follow-up on the new pick in one call.
- `ob-thread model ID --model P/M [--effort LEVEL] [--steps unlimited|default]`
  only changes the pick; it takes effect on the next message anyone posts.
  With no flags, `ob-thread model ID` prints the current effective
  model/effort, the step cap the thread runs under (`steps`), and which
  halves are pinned to this thread (`thread`) versus inherited.

Each flag is independent: omitting one keeps that half, `default` clears
that half back to the desktop default (`--steps default` = the capped agent,
the user's limit from Config, 512 by default). Switching to a model that does not
offer the thread's pinned effort drops the effort pin (reported as
`effortDropped`); an effort you pass explicitly that the model does not
offer is refused with the available levels, and nothing is posted or
stored. Typical use: a teammate started on a cheap fast model gets stuck
or reaches the hard part — switch it to a deep reasoner mid-task, or back
down when the remaining work is mechanical.

Examples:
  ob-thread start --sandbox locked --title "Untrusted paste" --message "Summarize the pasted text that follows"
  ob-thread start --standalone --title "Nightly sync" --display
  ob-thread start --council scrape-prices --from ses_YOURID --title "Scrape prices" --message "Scrape prices and save to /home/agent/workspace/prices.json"
  ob-thread start --council add-export --from ses_YOURID --persona "Software manager" --title "Add export" --message "Implement CSV export in ~/project/report-app"
  ob-thread start --standalone --title "Invoice follow-up" --dir "Billing" --display
  ob-thread start --council auth-review --from ses_YOURID --role Researcher --model grok/grok-4.5 --title "OAuth paths" --message "Map every OAuth path in ~/project/api"
  ob-thread start --council auth-review --from ses_YOURID --role Reviewer --persona "Software manager" --model openai/gpt-5 --effort high --steps unlimited --title "Token storage" --message "Review token storage in ~/project/api"
  ob-thread models
  ob-thread councils
  ob-thread council status auth-review
  ob-thread read ses_member123 4
  ob-thread activity ses_member123 40
  ob-thread activity ses_member123 --json
  ob-thread council close auth-review
  ob-thread dirs
  ob-thread list
  ob-thread wait ses_abc123 --timeout 30
  ob-thread wait ses_abc123 --timeout 90s
  ob-thread delete ses_abc123
  ob-thread delete --all
  ob-thread stop ses_abc123
  ob-thread post ses_abc123 "Stop editing; report what you changed so far"
  ob-thread relay obr_HANDLE "Voice transcript is ready"
  ob-thread post ses_abc123 --model openai/gpt-5 --effort high "Now the hard part: redesign the token cache"
  ob-thread post ses_abc123 --steps unlimited "continue: collect the test receipts where you stopped"
  ob-thread post ses_member --at 2026-12-08T07:25:00Z "continue: finish the report where you stopped"
  ob-thread post ses_member --scheduled
  ob-thread model ses_abc123
  ob-thread model ses_abc123 --model default --effort default
  ob-thread model ses_abc123 --steps unlimited
EOF
}

request() {
  method="$1"
  path="$2"
  body="${3:-}"
  # REQ_MAX_TIME bounds the call (#141): delivery verbs set it past the
  # control plane's own 30s prompt timeout, so the caller always gets a
  # receipt — its 502, or the explicit unconfirmed error below — instead of
  # hanging until the outer tool timeout kills it with no output at all.
  req_rc=0
  # Every observation is bounded too: a stalled status connection must not
  # outlive wait's overall deadline. Mutations are never replayed just because
  # their response was lost; the transport envelope says the result is unknown.
  max_time=${REQ_MAX_TIME:-45}
  if [ "$method" = "GET" ]; then max_time=${REQ_MAX_TIME:-20}; fi
  set -- --connect-timeout 5 --max-time "$max_time"
  if [ -n "$body" ]; then
    req_out=$(curl -sS "$@" -X "$method" -H "Authorization: Bearer $TOKEN" \
      --write-out '\n%{http_code}' -H "content-type: application/json" -d "$body" "$BASE$path") || req_rc=$?
  else
    req_out=$(curl -sS "$@" -X "$method" -H "Authorization: Bearer $TOKEN" --write-out '\n%{http_code}' "$BASE$path") || req_rc=$?
  fi
  if [ "$req_rc" -ne 0 ]; then
    retryable=false
    case "$req_rc" in 6|7|18|28|52|55|56) retryable=true ;; esac
    printf '{"code":"transport_unavailable","retryable":%s,"error":"request to control plane failed or timed out (curl %s) — result NOT confirmed; verify with ob-thread read/status before retrying (a retry of post/notify-parent/relay with the same text is deduplicated)"}' "$retryable" "$req_rc"
    return 0
  fi
  newline='
'
  http_code=${req_out##*"$newline"}
  case "$http_code" in
    [1-5][0-9][0-9]) req_out=${req_out%"$newline"*} ;;
    *) http_code=0 ;;
  esac
  if [ "$method" = "GET" ]; then
    case "$http_code" in
      429|5[0-9][0-9])
        # HTML proxy errors are observations too, never a successful empty
        # transcript. Do not echo the possibly sensitive proxy body.
        req_out=$(printf '%s' "$req_out" | jq --argjson status "$http_code" '
          if type == "object" then . + {retryable:true, httpStatus:$status}
          else error("not an object") end' 2>/dev/null) || \
          req_out=$(jq -n --argjson status "$http_code" '{error:"control-plane observation unavailable", code:"observation_unavailable", retryable:true, httpStatus:$status}')
        ;;
      404)
        req_out=$(printf '%s' "$req_out" | jq '. + {httpStatus:404}' 2>/dev/null) || req_out='{"error":"not found","httpStatus":404}'
        ;;
    esac
  fi
  printf '%s' "$req_out"
}

# Deterministic per-delivery id (#141): the same target+text hashes to the
# same id, so a retry after an unconfirmed timeout is a no-op receipt on the
# control plane instead of a duplicated prompt. Empty when sha256sum is
# unavailable — dedupe is best effort, delivery itself never depends on it.
dedupe_id() {
  if command -v sha256sum >/dev/null 2>&1; then
    printf '%s\n%s' "$1" "$2" | sha256sum | cut -d' ' -f1
  fi
}

jq_dedupe() {
  if [ -n "$1" ]; then
    jq --arg dedupeId "$1" '. + {dedupeId: $dedupeId}'
  else
    cat
  fi
}

urlencode() {
  printf '%s' "$1" | jq -sRr @uri
}

# A --model flag value on post/model: provider/model, or "default" to clear
# the thread's pin back to the desktop default.
check_model_flag() {
  case "$1" in
    default|?*/?*) ;;
    *)
      echo "ob-thread: --model must be provider/model or default (run \`ob-thread models\`)" >&2
      exit 2 ;;
  esac
}

# A --steps flag value on post/model: unlimited (the no-cap agent) or
# default (the capped agent).
check_steps_flag() {
  case "$1" in
    unlimited|default) ;;
    *)
      echo "ob-thread: --steps must be unlimited or default" >&2
      exit 2 ;;
  esac
}

# Adds one model-update half to a JSON body on stdin: an empty value leaves
# the half out (keep), "default" sends null (clear), anything else the value.
jq_model_half() {
  field="$1"
  value="$2"
  if [ -z "$value" ]; then
    cat
  elif [ "$value" = "default" ]; then
    jq --arg field "$field" '. + {($field): null}'
  else
    jq --arg field "$field" --arg value "$value" '. + {($field): $value}'
  fi
}

# Surfaces a dropped carried-over effort pin on stderr; stdout stays JSON.
warn_effort_dropped() {
  dropped=$(printf '%s' "$1" | jq -r '.effortDropped // empty' 2>/dev/null) || dropped=""
  if [ -n "$dropped" ]; then
    echo "ob-thread: the pinned effort \"$dropped\" is not offered by the new model and was dropped (desktop default applies)" >&2
  fi
}

# A finished turn that ran to the step cap reads as a clean `done`, but its
# final reply is opencode's forced wrap-up, not a completion receipt (#168).
# Said on stderr beside the JSON line; stdout stays JSON.
warn_step_cap() {
  reached=$(printf '%s' "$1" | jq -r '.stepCapReached // false' 2>/dev/null) || reached=false
  [ "$reached" = "true" ] || return 0
  steps=$(printf '%s' "$1" | jq -r '.steps // "?"' 2>/dev/null) || steps="?"
  cap=$(printf '%s' "$1" | jq -r '.stepCap // "?"' 2>/dev/null) || cap="?"
  if printf '%s' "$1" | jq -e '.stopSource == "watchdog"' >/dev/null; then
    echo "ob-thread: the last turn reached the step cap ($cap) and was stopped by the security watchdog. Read the watchdog skill. Never retry or evade the stopped action." >&2
    return 0
  fi
  relaunch=$(printf '%s' "$1" | jq -r '.relaunch // empty') || relaunch=""
  if [ -n "$relaunch" ]; then
    echo "ob-thread: the last turn ran $steps steps and reached the step cap ($cap). $relaunch" >&2
    return 0
  fi
  echo "ob-thread: the last turn ran $steps steps and reached the step cap ($cap) — its final reply is the forced wrap-up, not a completion receipt: verify deliverables; to continue past the cap, relaunch with ob-thread post $2 --steps unlimited \"continue: ...\"" >&2
}

# A thread that asked the user (ob-ask) is idle but not finished: what
# resumes it is the user's answer in the dashboard. Said on stderr beside
# the JSON line, so "done" is not read as "work complete".
warn_waiting() {
  waiting=$(printf '%s' "$1" | jq -r '.waitingForUser.title // empty' 2>/dev/null) || waiting=""
  [ -n "$waiting" ] || return 0
  echo "ob-thread: this thread waits for the user's answer to \"$waiting\" — the user answers in the dashboard and that answer resumes it by itself: nothing to post (a post is refused), do not start a replacement" >&2
}

fail_on_error() {
  msg=$(printf '%s' "$1" | jq -r '.error // empty' 2>/dev/null) || msg=""
  if [ -n "$msg" ]; then
    echo "ob-thread: $msg" >&2
    sugg=$(printf '%s' "$1" | jq -r 'if (.suggestions // []) | length > 0 then (.suggestions | "ob-thread: did you mean: " + join(", ")) else empty end' 2>/dev/null) || sugg=""
    if [ -n "$sugg" ]; then
      echo "$sugg" >&2
    fi
    exit 1
  fi
}

# A lost transport answer is not an error verdict: the typed envelope goes to
# stdout and the exit code is 3 (waitable), so a caller can tell "no answer
# yet" from a definite refusal (#283).
fail_or_transport() {
  if [ "$(printf '%s' "$1" | jq -r '.code // empty' 2>/dev/null)" = "transport_unavailable" ]; then
    printf '%s\n' "$1" | jq .
    exit 3
  fi
  fail_on_error "$1"
}

# A desktop mid-boot or mid-restart transiently answers "desktop is not
# running"/"not reachable" even though the caller lives on it. Retry a couple
# of times before giving up so a phase-detection race does not kill a batch
# script; any other error (or the final failure) is returned untouched.
request_retry_transient() {
  method="$1"
  path="$2"
  body="${3:-}"
  attempt=0
  while :; do
    out=$(request "$method" "$path" "$body")
    # Only read-only calls may retry an ambiguous transport outcome. Starting
    # another member after a lost POST acknowledgement can create two writers.
    if [ "$method" = "GET" ] && [ "$(printf '%s' "$out" | jq -r '(.retryable // false) or (.code == "provider_list_timeout")' 2>/dev/null)" = "true" ]; then
      attempt=$(( attempt + 1 ))
      if [ "$attempt" -ge 3 ]; then printf '%s' "$out"; return; fi
      sleep 2
      continue
    fi
    errmsg=$(printf '%s' "$out" | jq -r '.error // empty' 2>/dev/null) || errmsg=""
    case "$errmsg" in
      "desktop is not running" | "desktop is not reachable")
        attempt=$(( attempt + 1 ))
        if [ "$attempt" -ge 3 ]; then
          printf '%s' "$out"
          return
        fi
        sleep 2
        ;;
      *)
        printf '%s' "$out"
        return
        ;;
    esac
  done
}

[ $# -ge 1 ] || { usage; exit 2; }
cmd="$1"
shift

case "$cmd" in
  start)
    title=""
    message=""
    persona=""
    model=""
    effort=""
    dir=""
    council=""
    role=""
    from=""
    display=""
    steps=""
    sandbox=""
    standalone=""
    no_wake=""
    copyin=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --title)
          [ $# -ge 2 ] || { usage; exit 2; }
          title="$2"; shift 2 ;;
        --message)
          [ $# -ge 2 ] || { usage; exit 2; }
          message="$2"; shift 2 ;;
        --persona)
          [ $# -ge 2 ] || { usage; exit 2; }
          persona="$2"; shift 2 ;;
        --model)
          [ $# -ge 2 ] || { usage; exit 2; }
          model="$2"; shift 2 ;;
        --effort)
          [ $# -ge 2 ] || { usage; exit 2; }
          effort="$2"; shift 2 ;;
        --dir|--topic)
          [ $# -ge 2 ] || { usage; exit 2; }
          dir="$2"; shift 2 ;;
        --council)
          [ $# -ge 2 ] || { usage; exit 2; }
          council="$2"; shift 2 ;;
        --role)
          [ $# -ge 2 ] || { usage; exit 2; }
          role="$2"; shift 2 ;;
        --from)
          [ $# -ge 2 ] || { usage; exit 2; }
          from="$2"; shift 2 ;;
        --steps)
          [ $# -ge 2 ] || { usage; exit 2; }
          steps="$2"; shift 2 ;;
        --sandbox)
          [ $# -ge 2 ] || { usage; exit 2; }
          sandbox="$2"; shift 2 ;;
        --copy-in)
          [ $# -ge 2 ] || { usage; exit 2; }
          copyin="$copyin$2
"; shift 2 ;;
        --display)
          display=1; shift ;;
        --hidden)
          display=0; shift ;;
        --standalone)
          standalone=1; shift ;;
        --no-wake)
          no_wake=1; shift ;;
        *)
          echo "unknown option: $1" >&2; usage; exit 2 ;;
      esac
    done
    if [ -n "$sandbox" ]; then
      case "$model" in
        chat|small) model="open-bot-sandbox/$model" ;;
      esac
    fi
    if [ -n "$steps" ] && [ "$steps" != "unlimited" ]; then
      echo "ob-thread: --steps only accepts unlimited" >&2
      exit 2
    fi
    if [ -n "$model" ]; then
      case "$model" in
        ?*/?*) ;;
        *)
          echo "ob-thread: --model must be provider/model (run \`ob-thread models\`)" >&2
          exit 2 ;;
      esac
    fi
    if [ -n "$dir" ] && [ "$display" = "0" ]; then
      echo "ob-thread: --dir applies to visible threads and cannot be combined with --hidden" >&2
      exit 2
    fi
    if [ -n "$council" ] && [ -n "$dir" ]; then
      echo "ob-thread: --council members are hidden and cannot be combined with --dir" >&2
      exit 2
    fi
    if [ -n "$council" ] && [ "$display" = "1" ]; then
      echo "ob-thread: --council members are hidden and cannot be combined with --display" >&2
      exit 2
    fi
    if [ -n "$no_wake" ] && { [ -z "$standalone" ] || [ -n "$from" ]; }; then
      echo "ob-thread: --no-wake requires --standalone without --from" >&2
      exit 2
    fi
    if [ -n "$standalone" ] && [ -n "$council" ]; then
      echo "ob-thread: --standalone cannot be combined with --council" >&2
      exit 2
    fi
    if [ -n "$standalone" ] && [ -n "$sandbox" ]; then
      echo "ob-thread: --standalone cannot be combined with --sandbox" >&2
      exit 2
    fi
    if [ -z "$council" ] && [ -z "$sandbox" ] && [ -z "$standalone" ]; then
      echo "ob-thread: agent-started work runs in a council — pass --council NAME (a one-member council is fine), --sandbox PROFILE for a user-requested sandbox, or --standalone only when the user explicitly asked for a separate thread" >&2
      exit 2
    fi
    if [ -n "$sandbox" ]; then
      if [ -n "$council" ] || [ -n "$dir" ] || [ -n "$from" ] || [ -n "$steps" ] || [ -n "$effort" ]; then
        echo "ob-thread: --sandbox cannot be combined with --council/--dir/--from/--steps/--effort" >&2
        exit 2
      fi
      # chat/small ride the instance models; a provider/model ref is
      # brokered keylessly through the user's vault (validated at launch
      # by the control plane, which names the fix when the key is gone).
      case "$model" in
        ""|chat|small|open-bot-sandbox/chat|open-bot-sandbox/small) ;;
        ?*/?*) ;;
        *)
          echo "ob-thread: --model must be chat, small, or provider/model (openai/xai/openrouter/google, vault-brokered)" >&2
          exit 2 ;;
      esac
    elif [ -n "$copyin" ]; then
      echo "ob-thread: --copy-in only applies to --sandbox" >&2
      exit 2
    fi
    body="{}"
    if [ -n "$title" ]; then
      body=$(printf '%s' "$body" | jq --arg title "$title" '. + {title: $title}')
    fi
    visible="$display"
    if [ -z "$visible" ]; then
      if [ -n "$council" ]; then
        visible=0
      elif [ -n "$persona" ] || [ -n "$dir" ] || [ -n "$sandbox" ]; then visible=1; else visible=0; fi
    fi
    if [ "$visible" -eq 1 ]; then
      body=$(printf '%s' "$body" | jq '. + {display: true}')
    fi
    if [ -n "$persona" ]; then
      body=$(printf '%s' "$body" | jq --arg persona "$persona" '. + {persona: $persona}')
    fi
    if [ -n "$model" ]; then
      body=$(printf '%s' "$body" | jq --arg model "$model" '. + {model: $model}')
    fi
    if [ -n "$effort" ]; then
      body=$(printf '%s' "$body" | jq --arg effort "$effort" '. + {effort: $effort}')
    fi
    if [ -n "$dir" ]; then
      body=$(printf '%s' "$body" | jq --arg dir "$dir" '. + {dir: $dir}')
    fi
    if [ -n "$council" ]; then
      body=$(printf '%s' "$body" | jq --arg council "$council" '. + {council: $council}')
    fi
    if [ -n "$role" ]; then
      body=$(printf '%s' "$body" | jq --arg role "$role" '. + {role: $role}')
    fi
    if [ -n "$message" ]; then
      body=$(printf '%s' "$body" | jq --arg message "$message" '. + {message: $message}')
    fi
    if [ -n "$from" ]; then
      body=$(printf '%s' "$body" | jq --arg from "$from" '. + {from: $from}')
    fi
    if [ -z "$sandbox" ] && [ -n "${OPEN_BOT_SESSION_ID:-}" ]; then
      body=$(printf '%s' "$body" | jq --arg caller "$OPEN_BOT_SESSION_ID" '. + {callerSessionId: $caller}')
    fi
    if [ -n "$steps" ]; then
      body=$(printf '%s' "$body" | jq '. + {steps: "unlimited"}')
    fi
    if [ -n "$sandbox" ]; then
      body=$(printf '%s' "$body" | jq --arg sandbox "$sandbox" '. + {sandbox: $sandbox}')
    fi
    if [ -n "$standalone" ]; then
      body=$(printf '%s' "$body" | jq '. + {standalone: true}')
    fi
    if [ -n "$no_wake" ]; then
      body=$(printf '%s' "$body" | jq '. + {noWake: true}')
    fi
    if [ -n "$copyin" ]; then
      copyin_json=$(printf '%s' "$copyin" | jq -Rsc 'split("\n") | map(select(length > 0))')
      body=$(printf '%s' "$body" | jq --argjson copyIn "$copyin_json" '. + {copyIn: $copyIn}')
    fi
    out=$(request_retry_transient POST /api/threads "$body")
    fail_on_error "$out"
    warning=$(printf '%s' "$out" | jq -r '.warning // empty' 2>/dev/null) || warning=""
    if [ -n "$warning" ]; then
      echo "ob-thread: $warning" >&2
    fi
    printf '%s' "$out" | jq '{id, title, display} + (if .persona then {persona: .persona} else {} end) + (if .model then {model: .model} else {} end) + (if .effort then {effort: .effort} else {} end) + (if .dir then {dir: .dir} else {} end) + (if .council then {council: .council} else {} end) + (if .standalone then {standalone: .standalone} else {} end) + (if .wake then {wake: .wake} else {} end) + (if .sandbox then {sandbox: .sandbox} else {} end)'
    ;;
  sandbox-profiles)
    out=$(request GET /api/sandbox-profiles)
    fail_on_error "$out"
    printf '%s' "$out" | jq -r '.profiles[] | "\(.name)\(if .builtin then " (built-in)" else "" end) skills=\(.profile.skills | length) mcp=\(.profile.mcp | length) bash=\(.profile.tools.bash) network=\(.profile.network)"'
    ;;
  sandbox-export)
    [ $# -ge 1 ] || { usage; exit 2; }
    out=$(request POST "/api/sandbox/$(urlencode "$1")/export-to-desktop" "{}")
    fail_on_error "$out"
    printf '%s' "$out" | jq '{path}'
    ;;
  models)
    # A desktop mid-relaunch answers slowly or drops the socket (curl 52,
    # #279): the read-only lookup rides the transient retry.
    out=$(request_retry_transient GET /api/cron/models)
    fail_on_error "$out"
    printf '%s' "$out" | jq -r '.models[] | "\(.providerID)/\(.modelID)\(if .name then "  \(.name)" else "" end)\(if (.variants // []) | length > 0 then "  [efforts: \(.variants | join(", "))]" else "" end)"'
    ;;
  read)
    [ $# -ge 1 ] || { usage; exit 2; }
    id="$1"
    shift
    count="${1:-6}"
    case "$count" in
      ''|*[!0-9]*)
        echo "ob-thread: message count must be a whole number" >&2
        exit 2 ;;
    esac
    out=$(request_retry_transient GET "/api/opencode/session/$(urlencode "$id")/message")
    fail_on_error "$out"
    # Filter to text-bearing messages BEFORE taking the last N: a busy
    # teammate mid tool-loop has text-less last entries, and slicing first
    # printed a successful empty page (#106). Visible text follows the
    # dashboard rule: synthetic/ignored parts (the session-start memory,
    # profile and skills injection) and summary messages never print
    # (#200). The footnote counts visible messages, so "the last K of M"
    # is true whenever it appears, and names what was skipped.
    printf '%s' "$out" | jq -r --argjson n "$count" --arg id "$id" '
      if type != "array" then "(no messages)"
      else
        (map(
          . as $m |
          (if ($m.info.summary // false) == true then ""
           else ([ $m.parts[]?
                  | select(((.type // "text") == "text") and ((.synthetic // false) | not) and ((.ignored // false) | not))
                  | .text // empty
                  | select(type == "string")
                  | select(length > 0) ] | join("\n"))
           end) as $text |
          select($text | length > 0) | "[\($m.info.role)] \($text)"
        )) as $visible |
        ($visible | length) as $shown_total |
        (length - $shown_total) as $hidden |
        if $shown_total == 0
        then "(no text messages yet — recent activity is tool calls only, or only synthetic text and summaries; the thread may still be working: `ob-thread activity \($id)` shows the recent tool work, `ob-thread wait \($id)` blocks until it finishes)"
        elif $n == 0 or $shown_total <= $n
        then ($visible[-$n:] | join("\n\n")) + (if $hidden > 0 then "\n\n(all \($shown_total) text message(s) shown; \($hidden) more message(s) carry no visible text — tool-only entries hidden, plus synthetic/ignored parts and summaries; recent tool work: `ob-thread activity \($id)`)" else "" end)
        else ($visible[-$n:] | join("\n\n")) + "\n\n(showing the last \($n) visible of \($shown_total) text message(s)" + (if $hidden > 0 then "; \($hidden) more message(s) carry no visible text — tool-only entries hidden, plus synthetic/ignored parts and summaries" else "" end) + "; older text: `ob-thread read \($id) 0`; recent tool work: `ob-thread activity \($id)`)"
        end
      end'
    ;;
  activity)
    [ $# -ge 1 ] || { usage; exit 2; }
    id="$1"
    shift
    count=""
    json=0
    for arg in "$@"; do
      case "$arg" in
        --json) json=1 ;;
        -h|--help) usage; exit 0 ;;
        *)
          if [ -n "$count" ]; then
            echo "unknown option: $arg" >&2; usage; exit 2
          fi
          count="$arg" ;;
      esac
    done
    count="${count:-40}"
    case "$count" in
      ''|*[!0-9]*|0)
        echo "ob-thread: message count must be a whole number of at least 1" >&2
        exit 2 ;;
    esac
    # The compact tail for a busy teammate (#200): the control plane
    # derives bounded rows from the newest N raw messages on the same
    # manageable scope and route as `read`.
    out=$(request_retry_transient GET "/api/opencode/session/$(urlencode "$id")/message?view=activity&limit=$count")
    fail_on_error "$out"
    if [ "$(printf '%s' "$out" | jq -r 'if type == "object" and ((.rows // null) | type) == "array" then "activity" else "other" end' 2>/dev/null)" != "activity" ]; then
      echo "ob-thread: the control plane did not return the activity view for $id — it predates it (update the instance with bun run update), or did not answer JSON; ob-thread read $id still works" >&2
      exit 1
    fi
    if [ "$json" = 1 ]; then
      printf '%s' "$out" | jq -c .
      exit 0
    fi
    # Times are UTC (the desktop is UTC, like cron); a row with no
    # timestamp prints --:--:-- instead of the epoch.
    printf '%s' "$out" | jq -r '
      def clock: if . == null or . <= 0 then "--:--:--" else (. / 1000 | floor | strftime("%H:%M:%S")) end;
      def span: if .ms != null then "\(.ms)ms" elif .status == "running" or .status == "pending" then "running" else "no timing" end;
      . as $v |
      (if ($v.rows | length) == 0
       then "(no activity rows in the newest \($v.scanned) message(s) — only synthetic text, summaries, or empty entries)"
       else ($v.rows[] |
         if .tool == "text" then
           "\(.at | clock) text [\(.role // "?")] \(.title)"
         else
           "\(.at | clock) \(.tool) \(.status | if . == null or . == "" then "-" else . end) \(.title) (\(span))" +
           (if (.paths // []) | length > 0 then "  [\(.paths | join(", "))]" else "" end) +
           (if (.error // "") != "" then "  ! \(.error)" else "" end)
         end)
       end),
      "elided: synthetic=\($v.elided.synthetic // 0) toolOnly=\($v.elided.toolOnly // 0) summary=\($v.elided.summary // 0) dropped=\($v.dropped // 0)  total: \($v.total) message(s), scanned: \($v.scanned)"'
    ;;
  councils)
    out=$(request GET /api/councils)
    fail_on_error "$out"
    printf '%s' "$out" | jq -r 'if (.councils | length) == 0 then "(no councils yet)" else .councils[] | "- \(.name) — \(.members) member(s)" end'
    ;;
  council)
    [ $# -ge 2 ] || { usage; exit 2; }
    sub="$1"
    shift
    case "$sub" in
      status)
        [ $# -ge 1 ] || { usage; exit 2; }
        name="$1"
        out=$(request GET "/api/councils/$(urlencode "$name")/status")
        fail_on_error "$out"
        printf '%s' "$out" | jq -r '
          # The bracket tags: persona, model, effort, and the step cap the
          # member runs under (#168; absent on an older control plane).
          def review($command):
            "use \($command) once all reviewers are idle. A post is refused because a second prompt would void the report.";
          def tags: [(.persona // ""), (.model // ""), (.effort // ""), ((.stepCap // null) | if . == null then "" else "steps: " + tostring end)] | map(select(. != ""));
          # Registered jobs a stalled or step-cut member still owns. Absent
          # means the desktop did not answer: unknown, never "none". Jobs
          # started without --session belong to nobody in particular: they
          # are counted, so "none" never hides them.
          def owned:
            if (.processes // null) == null then ""
            elif (.processes | length) == 0 and ((.unattributedProcesses // 0) > 0) then "\n    owned processes: none registered under this member — \(.unattributedProcesses) job(s) on this desktop were started without --session and cannot be attributed (start jobs with ob-process start --session SESSION so the status of a stalled member lists them)"
            elif (.processes | length) == 0 then "\n    owned processes: none running"
            else "\n    owned processes still running: " + (.processes | map("\(.id) \(.name) (\(.state))") | join(", ")) + " — collect their receipts with ob-process wait ID"
            end;
          if .desktop and .desktop.running == false then
            "desktop is down" +
            (if .desktop.oomKilled then " (OOM-killed — check memory: fewer members, fewer browser tabs, capped build jobs)" else "" end) +
            "\n" + "revive the desktop, then rerun the council"
          elif (.members | length) == 0 then "(no members)"
          else
            (.statusVerified != false) as $verified |
            # The reviewers of a plugin review are resumed, never posted to: the
            # control plane refuses the post, and a second prompt would void
            # the report. Status names the command (absent on an older one).
            (.resume // "") as $resume |
            (if .statusError then "note: \(.statusError)" else empty end),
            (.members[] |
            "- [\(.sessionId)] \(if .role != "" then .role + " " else "" end)(\(if .status == "unknown" and $verified == false then "unknown — could not verify" else .status end)\(if .title != "" then " — " + .title else "" end))" +
            (if (tags | length) > 0 then " [" + (tags | join(" · ")) + "]" else "" end) +
            (if .stalled then
              "\n    STALLED: last turn did not end cleanly (\(.endDetail // .endState))" +
              (if .stopKind == "usage_limit" and $resume != "" then
                " — hit a provider usage limit" + (if .resetAt then " until \(.resetAt)" else "" end) +
                ". Once it lifts, " + review($resume)
              elif .stopKind == "usage_limit" then
                (if .resetAt then " — hit a provider usage limit; it lifts at \(.resetAt), so do not post before then: verify deliverables, then defer the relaunch with ob-thread post \(.sessionId) --at \(try ((.resetAt | gsub("\\.[0-9]+Z$"; "Z") | fromdateiso8601) + 300 | strftime("%Y-%m-%dT%H:%M:%SZ")) catch "<that time + 5 min, ISO with Z>") \"continue: ...\" (ob-thread post \(.sessionId) --scheduled shows it; ob-cron remove JOBID cancels)" else " — hit a provider usage limit: verify deliverables, relaunch with ob-thread post once the limit lifts" end)
              else
                (if .stopSource == "watchdog" then " — stopped by the security watchdog (\(.stopDetail // "finding " + (.watchdogFindingId // "?"))): read the watchdog skill, never retry or evade the stopped action"
                 elif .stopSource == "provider" then " — refused by the model provider (\(.stopDetail // "policy"))"
                 else "" end) +
                (if $resume == "" then " — verify deliverables, relaunch with ob-thread post"
                 elif .stopSource == "watchdog" then ""
                 else " — verify deliverables, then " + review($resume) end)
              end)
            else "" end) +
            (if .stepCapReached then
              "\n    STEP CAP: the last turn ran \(.steps) steps and reached the step cap (\(.stepCap)) — its final reply is the forced wrap-up, not a completion receipt: verify deliverables; " +
              (if $resume == "" then "to continue past the cap, relaunch with ob-thread post \(.sessionId) --steps unlimited \"continue: ...\""
               elif .stalled then "follow the stall guidance above"
               else review($resume) end)
            else "" end) +
            (if .question then "\n    WAITING FOR THE USER: it asked \"\(.question.title)\" (ob-ask) — idle until the user answers in the dashboard (the request sits in its council pane and under the bell, À traiter); that answer resumes it by itself and its completion wakes you then: do not post to it (refused while it waits), do not start a replacement, do not close the council on its account" else "" end) +
            # The owned-jobs line follows both verdicts, once, and only for a
            # member they apply to.
            (if .relaunch then "\n    NEVER STARTED: no brief found — \(.relaunch)" else "" end) +
            (if (.stalled or .stepCapReached) then owned else "" end) +
            (if .lastReply != "" then "\n    " + (.lastReply | gsub("\n"; "\n    ") | .[0:280]) else "" end))
          end'
        ;;
      close)
        force=""
        name=""
        for arg in "$@"; do
          case "$arg" in
            --force) force=1 ;;
            *) name="$arg" ;;
          esac
        done
        [ -n "$name" ] || { usage; exit 2; }
        # Closing deletes every member thread — refuse while one is still
        # working so unfinished work is not silently lost.
        status_out=$(request_retry_transient GET "/api/councils/$(urlencode "$name")/status" 2>/dev/null) || status_out=""
        # `unknown` is "could not verify" (#139), never confirmed running
        # work. Only a verified non-idle, non-unknown state is busy.
        busy=$(printf '%s' "$status_out" | jq -r '[.members[]? | select(.status == "busy" or .status == "retry" or .status == "starting")] | length' 2>/dev/null) || busy=""
        unverified=$(printf '%s' "$status_out" | jq -r 'if (.members | type) != "array" then 1 else ([.members[]? | select(.status == "unknown")] | length) end' 2>/dev/null) || unverified="1"
        if [ "$(printf '%s' "$status_out" | jq -r '.httpStatus // 0' 2>/dev/null)" = "404" ]; then unverified=0; fi
        if [ -z "$force" ] && [ -n "$busy" ] && [ "$busy" -gt 0 ]; then
          echo "ob-thread: $busy member(s) of $name are still running — check \`ob-thread council status $name\`, wait for them to finish, or pass --force to close anyway" >&2
          printf '%s' "$status_out" | jq -r '.members[]? | select(.status == "busy" or .status == "retry" or .status == "starting") | "  - [\(.sessionId)] \(if .role != "" then .role + " " else "" end)(\(.status))"' >&2
          exit 1
        fi
        if [ -z "$force" ] && [ -n "$unverified" ] && [ "$unverified" -gt 0 ]; then
          echo "ob-thread: could not verify $unverified member(s) of $name (status unknown) — that is not confirmed running work; retry \`ob-thread council status $name\` in a moment, or pass --force to close anyway" >&2
          exit 1
        fi
        force_query=""
        if [ -n "$force" ]; then force_query="?force=1"; fi
        out=$(request DELETE "/api/councils/$(urlencode "$name")$force_query")
        fail_on_error "$out"
        if [ "$(printf '%s' "$out" | jq -r '.closed // false')" = "true" ]; then
          printf '%s' "$out" | jq -r 'if (.deleted | length) > 0 then "deleted: " + (.deleted | join(", ")) else empty end'
          echo "council $name closed"
          echo "ob-thread: record the completed outcome — a file scope assigned in a brief was this council's coordination, not a lasting fact; if it was saved as memory, say it is released" >&2
          exit 0
        fi
        deleted=$(printf '%s' "$out" | jq -r '.deleted | length')
        if [ "$deleted" -gt 0 ]; then
          printf '%s' "$out" | jq -r '"deleted: " + (.deleted | join(", "))'
        fi
        printf '%s' "$out" | jq -r '.skipped[] | "skipped [\(.sessionId)]: \(.reason)"'
        if [ "$deleted" -eq 0 ]; then
          echo "ob-thread: nothing deleted; the council is kept for a retry" >&2
          exit 1
        fi
        if [ "$(printf '%s' "$out" | jq -r '.skipped | length')" -eq 0 ]; then
          echo "council $name closed"
          echo "ob-thread: record the completed outcome — a file scope assigned in a brief was this council's coordination, not a lasting fact; if it was saved as memory, say it is released" >&2
        else
          echo "council $name partially closed; remaining members are still tracked"
        fi
        ;;
      *)
        echo "unknown council command: $sub" >&2; usage; exit 2 ;;
    esac
    ;;
  dirs)
    out=$(request GET /api/thread-dirs)
    fail_on_error "$out"
    printf '%s' "$out" | jq -r 'if (.dirs | length) == 0 then "(no folders yet)" else .dirs[] | "- [\(.id)] \(.name)\(if .project then " · project: \(.project.slug)" else "" end)" end'
    ;;
  list)
    out=$(request GET /api/threads)
    fail_on_error "$out"
    printf '%s' "$out" | jq -r '.threads[] | "- [\(.id)] \(.title)"'
    ;;
  wait)
    [ $# -ge 1 ] || { usage; exit 2; }
    id="$1"
    shift
    timeout_arg="60"
    while [ $# -gt 0 ]; do
      case "$1" in
        --timeout)
          [ $# -ge 2 ] || { usage; exit 2; }
          timeout_arg="$2"; shift 2 ;;
        -h|--help)
          usage; exit 0 ;;
        *)
          echo "unknown option: $1" >&2; usage; exit 2 ;;
      esac
    done
    # --timeout is MINUTES (#164): a bare number, or Nm. Ns is the explicit
    # seconds form. The sibling `screen --wait SEC` is seconds, so the unit
    # is never left implicit: it is announced on stderr below and every
    # JSON line carries timeoutSeconds/timeoutMinutes/deadlineAt.
    timeout_unit=min
    case "$timeout_arg" in
      *[!0-9mMsS]*)
        timeout_arg="invalid" ;;
      *[mM])
        timeout_arg="${timeout_arg%[mM]}" ;;
      *[sS])
        timeout_arg="${timeout_arg%[sS]}"
        timeout_unit=sec ;;
    esac
    case "$timeout_arg" in
      ''|*[!0-9]*)
        echo "ob-thread: --timeout must be a whole number of minutes (a bare number, or Nm) or seconds (Ns) — e.g. --timeout 30, 2m, 90s" >&2
        exit 2 ;;
    esac
    # Strip leading zeros: shell arithmetic reads 08/09 as broken octal
    # and 010 as eight, so "05" must become "5" before any $(( ... )).
    while [ "${#timeout_arg}" -gt 1 ] && [ "${timeout_arg#0}" != "$timeout_arg" ]; do
      timeout_arg="${timeout_arg#0}"
    done
    # Six or more digits can only be out of range, and keeps the shell's
    # integer comparisons away from overflow.
    if [ "${#timeout_arg}" -ge 6 ]; then
      echo "ob-thread: --timeout is limited to 1-110 minutes (up to 6600s)" >&2
      exit 2
    fi
    if [ "$timeout_unit" = sec ]; then
      if [ "$timeout_arg" -lt 1 ] || [ "$timeout_arg" -gt 6600 ]; then
        echo "ob-thread: --timeout is limited to 1-110 minutes (up to 6600s)" >&2
        exit 2
      fi
      timeout_seconds="$timeout_arg"
    else
      if [ "$timeout_arg" -lt 1 ] || [ "$timeout_arg" -gt 110 ]; then
        echo "ob-thread: --timeout is limited to 1-110 minutes" >&2
        exit 2
      fi
      timeout_seconds=$(( timeout_arg * 60 ))
    fi
    started=$(date +%s)
    deadline=$(( started + timeout_seconds ))
    if [ $(( timeout_seconds % 60 )) -eq 0 ]; then
      budget="$(( timeout_seconds / 60 )) min (${timeout_seconds}s)"
    else
      budget="${timeout_seconds}s"
    fi
    echo "ob-thread: waiting up to $budget for $id — --timeout is minutes; use a suffix like 90s for seconds" >&2
    errors=0
    while :; do
      now=$(date +%s)
      remaining=$((deadline - now))
      if [ "$remaining" -le 0 ]; then
        jq -n --arg id "$id" --argjson waited "$((now - started))" \
          --argjson seconds "$timeout_seconds" --argjson deadline "$deadline" \
          '{id:$id, running:null, state:"unknown", waitedSeconds:$waited, timeout:true,
            timeoutSeconds:$seconds, timeoutMinutes:(($seconds / 60 * 100 | round) / 100),
            deadlineAt:($deadline | todate), code:"status_unavailable"}'
        exit 1
      fi
      request_budget=20
      if [ "$remaining" -lt "$request_budget" ]; then request_budget=$remaining; fi
      out=$(REQ_MAX_TIME=$request_budget request GET "/api/threads/$(urlencode "$id")/status" 2>/dev/null) || out=""
      state=""
      if [ -n "$out" ]; then
        state=$(printf '%s' "$out" | jq -r '.state // empty' 2>/dev/null) || state=""
        if [ -z "$state" ]; then
          # A booting desktop transiently answers "desktop is not running";
          # the next poll succeeds, so ride the same retry budget as hiccups.
          errmsg=$(printf '%s' "$out" | jq -r '.error // empty' 2>/dev/null) || errmsg=""
          transient=$(printf '%s' "$out" | jq -r '.retryable // false' 2>/dev/null) || transient=false
          case "$errmsg:$transient" in
            "desktop is not running:"*|"desktop is not reachable:"*|*:true) ;;
            *) fail_on_error "$out" ;;
          esac
        fi
      fi
      if [ -n "$state" ] && [ "$state" != "unknown" ]; then
        errors=0
        now=$(date +%s)
        if [ "$state" != "busy" ] && [ "$state" != "starting" ]; then
          printf '%s' "$out" | jq --argjson waited "$((now - started))" \
            --argjson seconds "$timeout_seconds" --argjson deadline "$deadline" \
            '. + {waitedSeconds:$waited, timeout:false,
                  timeoutSeconds:$seconds, timeoutMinutes:(($seconds / 60 * 100 | round) / 100),
                  deadlineAt:($deadline | todate)}'
          warn_step_cap "$out" "$id"
          warn_waiting "$out"
          exit 0
        fi
        if [ "$now" -ge "$deadline" ]; then
          printf '%s' "$out" | jq --argjson waited "$((now - started))" \
            --argjson seconds "$timeout_seconds" --argjson deadline "$deadline" \
            '. + {waitedSeconds:$waited, timeout:true,
                  timeoutSeconds:$seconds, timeoutMinutes:(($seconds / 60 * 100 | round) / 100),
                  deadlineAt:($deadline | todate)}'
          exit 0
        fi
      else
        errors=$(( errors + 1 ))
        if [ "$errors" -ge 12 ]; then
          echo "ob-thread: status check keeps failing" >&2
          now=$(date +%s)
          jq -n --arg id "$id" --argjson waited "$((now - started))" \
            --argjson seconds "$timeout_seconds" --argjson deadline "$deadline" \
            '{id:$id, running:null, state:"unknown", waitedSeconds:$waited, timeout:false,
              timeoutSeconds:$seconds, timeoutMinutes:(($seconds / 60 * 100 | round) / 100),
              deadlineAt:($deadline | todate), code:"status_unavailable"}'
          exit 1
        fi
      fi
      now=$(date +%s)
      remaining=$((deadline - now))
      delay=5
      if [ "$remaining" -lt "$delay" ]; then delay=$remaining; fi
      if [ "$delay" -gt 0 ]; then sleep "$delay"; fi
    done
    ;;
  screen)
    [ $# -ge 1 ] && [ $# -le 4 ] || { usage; exit 2; }
    id="$1"
    shift
    method=GET
    wait_s=""
    release=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --ensure)
          method=POST
          shift
          ;;
        --wait)
          [ $# -ge 2 ] || { usage; exit 2; }
          wait_s="$2"
          shift 2
          method=POST
          ;;
        --release)
          release=1
          method=POST
          shift
          ;;
        *)
          usage
          exit 2
          ;;
      esac
    done
    if [ "$release" = 1 ]; then
      out=$(request POST "/api/threads/$(urlencode "$id")/screen/release")
      fail_or_transport "$out"
      printf '%s\n' "$out" | jq .
      exit 0
    fi
    if [ -n "$wait_s" ]; then
      case "$wait_s" in
        '' | *[!0-9]*) usage; exit 2 ;;
      esac
      [ "$wait_s" -ge 1 ] && [ "$wait_s" -le 240 ] || {
        echo "ob-thread: --wait is limited to 1-240 seconds" >&2
        exit 2
      }
      body=$(jq -n --argjson wait "$wait_s" '{waitSeconds: $wait}')
      # The route blocks until capacity or the deadline; the request
      # deadline must exceed the wait plus provisioning slack.
      out=$(request POST "/api/threads/$(urlencode "$id")/screen" "$body" $((wait_s + 60)))
    elif [ "$method" = POST ]; then
      out=$(request POST "/api/threads/$(urlencode "$id")/screen" '{}' 60)
    else
      # Read-only: a restarting desktop or a lost answer gets its bounded retry.
      out=$(request_retry_transient "$method" "/api/threads/$(urlencode "$id")/screen")
    fi
    fail_or_transport "$out"
    printf '%s\n' "$out" | jq .
    if [ "$method" = POST ] || [ -n "$wait_s" ]; then
      state=$(printf '%s' "$out" | jq -r '.state // empty')
      case "$state" in
        ready) exit 0 ;;
        allocating)
          # Still provisioning is waitable, not failed: exit 3, the same code
          # the browser CLIs use for their "provisioning" receipt. The
          # receipt says what the allocation waits for and for how long
          # (#305); an older control plane answers without them.
          reason=$(printf '%s' "$out" | jq -r '
            "waiting for " + (
              if .step == "queued" then "the screen queue of this desktop (" + ((.queuedAhead // 0) | tostring) + " screen operation(s) ahead)"
              elif .step == "starting" then "the screen processes to start"
              elif .step == "readiness" then "the browser and VNC to answer"
              elif .step == "replacing" then "another screen to be stopped first"
              else "the allocator" end)
            + (if (.waitingSeconds // null) != null then " — " + (.waitingSeconds | tostring) + "s so far" else "" end)' 2>/dev/null) || reason="the allocator"
          echo "ob-thread: screen is still provisioning (state allocating; $reason) — exit 3 means waitable, not failed; rerun with --ensure --wait SEC, or the same command once after ~30s" >&2
          exit 3
          ;;
        *) exit 1 ;;
      esac
    fi
    ;;
  delete)
    ids=""
    all=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --all)
          all=1; shift ;;
        -h|--help)
          usage; exit 0 ;;
        --*)
          echo "unknown option: $1" >&2; usage; exit 2 ;;
        *)
          if [ -z "$ids" ]; then ids="$1"; else ids="$ids
$1"; fi
          shift ;;
      esac
    done
    if [ -n "$all" ]; then
      out=$(request GET /api/threads)
      fail_on_error "$out"
      ids=$(printf '%s' "$out" | jq -r '.threads[].id // empty' 2>/dev/null) || ids=""
      if [ -z "$ids" ]; then
        echo "ob-thread: nothing to delete" >&2
        exit 1
      fi
    elif [ -z "$ids" ]; then
      usage
      exit 2
    fi
    body=$(printf '%s' "$ids" | jq -R . | jq -s '{ids: .}')
    out=$(request DELETE /api/threads "$body")
    fail_on_error "$out"
    deleted=$(printf '%s' "$out" | jq -r '.deleted | length')
    if [ "$deleted" -gt 0 ]; then
      printf '%s' "$out" | jq -r '"deleted: " + (.deleted | join(", "))'
    fi
    printf '%s' "$out" | jq -r '.skipped[] | "skipped [\(.id)]: \(.reason)"'
    if [ "$deleted" -eq 0 ]; then
      exit 1
    fi
    ;;
  stop)
    [ $# -eq 1 ] || { usage; exit 2; }
    out=$(request POST "/api/threads/$(urlencode "$1")/stop")
    fail_on_error "$out"
    printf '%s' "$out" | jq '{id, stopped}'
    ;;
  parent)
    [ $# -eq 1 ] || { usage; exit 2; }
    out=$(request GET "/api/threads/$(urlencode "$1")/parent")
    fail_on_error "$out"
    parent_id=$(printf '%s' "$out" | jq -r '.parent // empty')
    if [ -n "$parent_id" ]; then
      printf '%s\n' "$parent_id"
    else
      echo "no delegating thread recorded for $1" >&2
      exit 1
    fi
    ;;
  detach)
    [ $# -eq 1 ] || { usage; exit 2; }
    out=$(request POST "/api/threads/$(urlencode "$1")/detach")
    fail_on_error "$out"
    printf '%s' "$out" | jq '{id, detached, parent}'
    ;;
  notify-parent)
    [ $# -ge 2 ] || { usage; exit 2; }
    id="$1"
    shift
    text="$*"
    body=$(jq -n --arg message "$text" '{message: $message}' | jq_dedupe "$(dedupe_id "$id" "$text")")
    out=$(REQ_MAX_TIME=45 request_retry_transient POST "/api/threads/$(urlencode "$id")/notify-parent" "$body")
    fail_on_error "$out"
    printf '%s' "$out" | jq '{id, parent, notified} + (if .deduplicated then {deduplicated: .deduplicated} else {} end)'
    ;;
  relay)
    [ $# -ge 2 ] || { usage; exit 2; }
    handle="$1"
    shift
    text="$*"
    body=$(jq -n --arg token "$handle" --arg message "$text" '{token: $token, message: $message}' | jq_dedupe "$(dedupe_id "$handle" "$text")")
    out=$(REQ_MAX_TIME=45 request_retry_transient POST "/api/thread-relay" "$body")
    fail_on_error "$out"
    printf '%s' "$out" | jq '{targetSessionId, delivered, remainingUses} + (if .deduplicated then {deduplicated: .deduplicated} else {} end)'
    ;;
  post)
    [ $# -ge 2 ] || { usage; exit 2; }
    id="$1"
    shift
    model=""
    effort=""
    steps=""
    at=""
    at_given=0
    scheduled=""
    # Flags come before the text; the first non-flag word (or --) starts it,
    # so message text may itself contain --model later on.
    while [ $# -gt 0 ]; do
      case "$1" in
        --model)
          [ $# -ge 2 ] || { usage; exit 2; }
          model="$2"; shift 2 ;;
        --effort)
          [ $# -ge 2 ] || { usage; exit 2; }
          effort="$2"; shift 2 ;;
        --steps)
          [ $# -ge 2 ] || { usage; exit 2; }
          steps="$2"; shift 2 ;;
        --at)
          [ $# -ge 2 ] || { usage; exit 2; }
          at="$2"; at_given=1; shift 2 ;;
        --scheduled)
          scheduled=1; shift ;;
        --)
          shift; break ;;
        --*)
          echo "unknown option: $1 (flags go before the text; use -- when the text starts with a flag)" >&2; usage; exit 2 ;;
        *)
          break ;;
      esac
    done
    if [ "$at_given" = 1 ] && [ -z "$at" ]; then
      # An empty time must never fall through to an immediate post.
      echo "ob-thread: --at needs a time (an empty one would post immediately)" >&2
      exit 2
    fi
    if [ -n "$scheduled" ]; then
      # Inspect only: the member's pending deferred post, or `none`.
      if [ $# -gt 0 ] || [ -n "$at" ] || [ -n "$model" ] || [ -n "$effort" ] || [ -n "$steps" ]; then
        echo "ob-thread: --scheduled takes no text, --at, or model flags (it only prints the pending deferred post)" >&2
        exit 2
      fi
      out=$(request GET "/api/threads/$(urlencode "$id")/post/scheduled")
      fail_on_error "$out"
      if [ -z "$(printf '%s' "$out" | jq -r '.scheduled.jobId // empty' 2>/dev/null)" ]; then
        echo "none"
      else
        printf '%s' "$out" | jq '.scheduled'
      fi
      exit 0
    fi
    [ $# -ge 1 ] || { usage; exit 2; }
    if [ -n "$model" ]; then
      check_model_flag "$model"
    fi
    if [ -n "$steps" ]; then
      check_steps_flag "$steps"
    fi
    if [ -n "$at" ] && { [ -n "$model" ] || [ -n "$effort" ] || [ -n "$steps" ]; }; then
      echo "ob-thread: --at cannot switch model, effort, or steps — run \`ob-thread model $id --model PROVIDER/MODEL\` or \`ob-thread model $id --steps unlimited\` first; that pick applies to the deferred prompt" >&2
      exit 2
    fi
    text="$*"
    if [ -n "$at" ]; then
      # A deferred post is durable and deduplicated by its one slot per
      # member, so it carries no in-memory dedupeId (a lost receipt is
      # resolved by --scheduled, never by a blind replay).
      body=$(jq -n --arg message "$text" --arg at "$at" '{message: $message, at: $at}')
      out=$(REQ_MAX_TIME=45 request_retry_transient POST "/api/threads/$(urlencode "$id")/post" "$body")
      fail_on_error "$out"
      printf '%s' "$out" | jq '{id, posted, scheduled} + (if .replaced then {replaced: true} else {} end)'
    else
      body=$(jq -n --arg message "$text" '{message: $message}' | jq_model_half model "$model" | jq_model_half effort "$effort" | jq_model_half steps "$steps" | jq_dedupe "$(dedupe_id "$id" "$text")")
      out=$(REQ_MAX_TIME=45 request_retry_transient POST "/api/threads/$(urlencode "$id")/post" "$body")
      fail_on_error "$out"
      warn_effort_dropped "$out"
      # An older control plane drops the `steps` key and posts on the old
      # cap: say so, instead of letting the switch look applied.
      if [ -n "$steps" ] && [ "$(printf '%s' "$out" | jq -r 'has("steps")' 2>/dev/null)" != "true" ]; then
        echo "ob-thread: the control plane did not confirm the --steps switch (it may predate it) — the message was posted; read the cap with \`ob-thread model $id\`" >&2
      fi
      printf '%s' "$out" | jq '{id, posted} + (if .deduplicated then {deduplicated: .deduplicated} else {} end) + (if .model then {model: .model} else {} end) + (if .effort then {effort: .effort} else {} end) + (if .steps then {steps: .steps} else {} end) + (if .effortDropped then {effortDropped: .effortDropped} else {} end)'
    fi
    ;;
  model)
    [ $# -ge 1 ] || { usage; exit 2; }
    id="$1"
    shift
    model=""
    effort=""
    steps=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --model)
          [ $# -ge 2 ] || { usage; exit 2; }
          model="$2"; shift 2 ;;
        --effort)
          [ $# -ge 2 ] || { usage; exit 2; }
          effort="$2"; shift 2 ;;
        --steps)
          [ $# -ge 2 ] || { usage; exit 2; }
          steps="$2"; shift 2 ;;
        *)
          echo "unknown option: $1" >&2; usage; exit 2 ;;
      esac
    done
    if [ -n "$model" ]; then
      check_model_flag "$model"
    fi
    if [ -n "$steps" ]; then
      check_steps_flag "$steps"
    fi
    if [ -z "$model" ] && [ -z "$effort" ] && [ -z "$steps" ]; then
      out=$(request GET "/api/threads/$(urlencode "$id")/model")
    else
      body=$(printf '{}' | jq_model_half model "$model" | jq_model_half effort "$effort" | jq_model_half steps "$steps")
      out=$(request_retry_transient POST "/api/threads/$(urlencode "$id")/model" "$body")
    fi
    fail_on_error "$out"
    warn_effort_dropped "$out"
    # `steps` is the cap the thread runs under (a number, or "unlimited");
    # absent when an older control plane does not report it.
    printf '%s' "$out" | jq '{id, model, effort, thread} + (if .stepCap != null then {steps: .stepCap} else {} end) + (if .effortDropped then {effortDropped: .effortDropped} else {} end)'
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    echo "unknown command: $cmd" >&2; usage; exit 2
    ;;
esac
