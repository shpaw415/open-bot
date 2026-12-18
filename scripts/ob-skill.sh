#!/bin/sh
# ob-skill — create and manage the user's custom skills, and file them into
# dashboard skill groups (directories). Skills live in the desktop's
# OpenViking; groups are the Skills-tab sections (same store ob-group edits).
# Talks to the open-bot control plane; never prints the auth token.
set -eu

BASE="${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}"
TOKEN="${OPEN_BOT_LLM_TOKEN:?OPEN_BOT_LLM_TOKEN is not set}"

usage() {
  cat >&2 <<'EOF'
Usage:
  ob-skill list [--scope personal|company|project|pack] [--project SLUG]
  ob-skill get NAME [--scope personal|company|project|pack] [--project SLUG] [--json]
  ob-skill save NAME --description "one line" (--file FILE|- | --body TEXT)
                      [--group LABEL] [--scope personal|company|project] [--project SLUG]
  ob-skill rename OLD NEW [--scope personal|company|project] [--project SLUG]
  ob-skill delete NAME [--scope personal|company|project] [--project SLUG]
  ob-skill group NAME --label LABEL | --none

Receipts name a state: state=synced (OpenViking returned the skill) or
state=accepted (pending sync: this body is the durable authored revision,
reads return it, and OpenViking synchronization retries on read and wake —
do not re-save). --json prints the server receipt instead of the text.
save creates or replaces a skill (same name = replace). --group files it
into the skill group LABEL, creating the group when missing — the one-call
"make a skill and put it in its group". rename keeps the group membership.
group moves one skill between groups (--none back to Ungrouped).
--scope personal|company|project (with --project SLUG) targets shared
company or project skills when shared OpenViking is enabled.
Skill names: kebab-case slugs, 1-64 chars, not a built-in name.
EOF
}

# One request, one attempt: a transport failure is a typed receipt, not a raw
# curl line ending the command (#179: `curl: (52) Empty reply from server`
# came from that exit). Replays live in request_read below.
request() {
  method="$1"
  path="$2"
  body="${3:-}"
  # --max-time: the server bounds a save to ~15 s (plus a short rollback
  # grace); 35 s is the hard stop so the CLI never hangs forever on a
  # wedged control plane, and never outlives callers by minutes.
  req_rc=0
  if [ -n "$body" ]; then
    req_out=$(curl -sS --connect-timeout 5 --max-time 35 -X "$method" \
      -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
      -d "$body" --write-out '\n%{http_code}' "$BASE$path") || req_rc=$?
  else
    req_out=$(curl -sS --connect-timeout 5 --max-time 35 -X "$method" \
      -H "Authorization: Bearer $TOKEN" --write-out '\n%{http_code}' \
      "$BASE$path") || req_rc=$?
  fi
  if [ "$req_rc" -ne 0 ]; then
    retryable=false
    case "$req_rc" in 6|7|18|28|52|55|56) retryable=true ;; esac
    printf '{"code":"transport_unavailable","retryable":%s,"error":"request to the control plane failed or timed out (curl %s) — result NOT confirmed; read back with ob-skill get before retrying a save"}\n' "$retryable" "$req_rc"
    return 0
  fi
  newline='
'
  http_code=${req_out##*"$newline"}
  case "$http_code" in
    [1-5][0-9][0-9]) req_out=${req_out%"$newline"*} ;;
    *) http_code=0 ;;
  esac
  # A 2xx answer is returned as it came (#317: this branch used to match every
  # 1xx-5xx status, 200 included, so each healthy answer gained an error and
  # every verb exited 1). Anything else is an object with .error, .code and
  # .httpStatus — also when a proxy answered with HTML instead of JSON, or
  # with nothing. A fallback names the status and the body's key names, never
  # a value.
  case "$http_code" in
    2[0-9][0-9]) ;;
    [1-5][0-9][0-9])
      if [ -z "$req_out" ]; then
        req_out=$(jq -cn --argjson status "$http_code" \
          '{error:("control plane answered HTTP " + ($status|tostring) + " with an empty body"), code:"http_error", httpStatus:$status}')
      elif printf '%s' "$req_out" | jq -e 'type == "object"' >/dev/null 2>&1; then
        req_out=$(printf '%s' "$req_out" | jq --argjson status "$http_code" \
          '(. | keys | join(", ")) as $keys | . + {httpStatus:$status} | if .error then . else . + {error:("control plane answered HTTP " + ($status|tostring) + " without an error body (keys: " + $keys + ")"), code:(.code // "http_error")} end')
      else
        req_out=$(jq -cn --argjson status "$http_code" \
          '{error:("control plane answered with a non-JSON body (HTTP " + ($status|tostring) + ")"), code:"http_error", httpStatus:$status}')
      fi
      ;;
  esac
  printf '%s' "$req_out"
}

# A read repeats exactly once when the first outcome was transient (a
# transport failure or a 5xx). A save, rename or delete is never replayed on
# a lost acknowledgement — the caller reads back first, because a replayed
# write could replace a newer edit.
request_read() {
  out=$(request GET "$1")
  if [ "$(printf '%s' "$out" | jq -r '(.retryable // false) or ((.httpStatus // 0) >= 500)' 2>/dev/null)" = "true" ]; then
    sleep 1
    out=$(request GET "$1")
  fi
  printf '%s' "$out"
}

fail_on_error() {
  msg=$(printf '%s' "$1" | jq -r '.error // empty' 2>/dev/null) || msg=""
  if [ -n "$msg" ]; then
    echo "ob-skill: $msg" >&2
    exit 1
  fi
}

urlencode() {
  printf '%s' "$1" | jq -sRr @uri
}

# Resolve a skill-group label to its directory id, creating the group when
# missing (case-insensitive, like the dashboard's duplicate check).
dir_id_for_label() {
  label="$1"
  dirs=$(request GET "/api/catalog/dirs?kind=skill")
  fail_on_error "$dirs"
  id=$(printf '%s' "$dirs" | jq -r --arg l "$label" \
    '.dirs[] | select((.label | ascii_downcase) == ($l | ascii_downcase)) | .id' \
    | head -n 1)
  if [ -z "$id" ]; then
    made=$(request POST /api/catalog/dirs \
      "$(jq -n '{kind: "skill", label: $label}' --arg label "$label")")
    fail_on_error "$made"
    id=$(printf '%s' "$made" | jq -r '.id')
  fi
  printf '%s' "$id"
}

assign_group() {
  name="$1"
  label="$2"
  if [ "$label" = "none" ]; then
    body=$(jq -n --arg name "$name" \
      '{kind: "skill", names: [$name], dirId: null}')
  else
    dir_id=$(dir_id_for_label "$label")
    body=$(jq -n --arg name "$name" --arg dirId "$dir_id" \
      '{kind: "skill", names: [$name], dirId: $dirId}')
  fi
  out=$(request PUT /api/catalog/dirs/assign "$body")
  fail_on_error "$out"
}

read_body() {
  if [ -n "$body_text" ] && [ -n "$file" ]; then
    echo "ob-skill: pass only one of --body or --file" >&2
    exit 2
  fi
  if [ -n "$body_text" ]; then
    printf '%s' "$body_text"
    return
  fi
  if [ "$file" = "-" ]; then
    # Reading a terminal stdin blocks forever waiting for EOF (field
    # 2026-11-07: `save --file -` typed without a pipe hung the CLI).
    if [ -t 0 ]; then
      echo "ob-skill: --file - reads piped stdin, but stdin is a terminal — pipe into the command or use --body TEXT" >&2
      exit 2
    fi
    cat
  elif [ -n "$file" ]; then
    cat "$file"
  else
    echo "ob-skill: --file FILE|- or --body TEXT is required" >&2
    exit 2
  fi
}

[ $# -ge 1 ] || { usage; exit 2; }
cmd="$1"
shift

description=""
group_label=""
body_text=""
file=""
scope=""
project_slug=""
json_output="false"
pos_count=0
name=""
old_name=""

while [ $# -gt 0 ]; do
  case "$1" in
    --description)
      [ $# -ge 2 ] || { usage; exit 2; }
      description="$2"; shift 2 ;;
    --group)
      [ $# -ge 2 ] || { usage; exit 2; }
      group_label="$2"; shift 2 ;;
    --body)
      [ $# -ge 2 ] || { usage; exit 2; }
      body_text="$2"; shift 2 ;;
    --file)
      [ $# -ge 2 ] || { usage; exit 2; }
      file="$2"; shift 2 ;;
    --scope)
      [ $# -ge 2 ] || { usage; exit 2; }
      scope="$2"; shift 2 ;;
    --project)
      [ $# -ge 2 ] || { usage; exit 2; }
      project_slug="$2"; shift 2 ;;
    --label)
      [ $# -ge 2 ] || { usage; exit 2; }
      group_label="$2"; shift 2 ;;
    --none)
      group_label="none"; shift 1 ;;
    --json)
      json_output="true"; shift 1 ;;
    --*)
      echo "unknown option: $1" >&2; usage; exit 2 ;;
    *)
      pos_count=$((pos_count + 1))
      case "$pos_count" in
        1) name="$1" ;;
        2) old_name="$1" ;;
        *)
          echo "unexpected argument: $1" >&2; usage; exit 2 ;;
      esac
      shift 1 ;;
  esac
done

if [ -n "$project_slug" ] && [ -z "$scope" ]; then
  scope="project"
fi
if [ -n "$project_slug" ] && [ "$scope" != "project" ]; then
  echo "ob-skill: --project can only be used with --scope project" >&2
  exit 2
fi
if [ -n "$group_label" ] && [ -n "$scope" ] && [ "$scope" != "personal" ]; then
  echo "ob-skill: --group applies to personal skills only" >&2
  exit 2
fi

scope_query() {
  sep="$1"
  q=""
  if [ -n "$scope" ]; then
    q="${sep}scope=$(urlencode "$scope")"
    sep="&"
  fi
  if [ -n "$project_slug" ]; then
    q="${q}${sep}project=$(urlencode "$project_slug")"
  fi
  printf '%s' "$q"
}

case "$cmd" in
  list)
    out=$(request GET "/api/skills$(scope_query "?")")
    fail_on_error "$out"
    if [ "$(printf '%s' "$out" | jq -r '.partial // false')" = "true" ]; then
      partial_note=$(printf '%s' "$out" | jq -r '.note // "showing durable pending skills while OpenViking is unavailable"')
      echo "ob-skill: partial catalog — $partial_note" >&2
    fi
    printf '%s' "$out" | jq -r '.skills[]
      | (if .seed then "[seed] "
         elif .teamPack then "[pack:" + (.teamPack.name // .teamPack.id // "pack") + "] "
         elif .plugin then "[plugin:" + (if (.plugin | type) == "object" then (.plugin.id // .plugin.name // "plugin") else .plugin end) + "] "
         elif .scope == "company" then "[company] "
         elif .scope == "project" then "[project:" + (.projectSlug // "project") + "] "
         else "" end)
        + .name
        + (if (.description // "") == "" then "" else " — " + .description end)
        + (if .teamPack and (((.aliases // [])[0] // .runtimeName // "") != "")
           then "  (ref: " + ((.aliases // [])[0] // .runtimeName) + ")"
           else "" end)
        + (if .group then "  (group: " + .group + ")" else "" end)'
    ;;
  get)
    [ -n "$name" ] && [ "$pos_count" -eq 1 ] || { usage; exit 2; }
    out=$(request_read "/api/skills?name=$(urlencode "$name")$(scope_query "&")")
    msg=$(printf '%s' "$out" | jq -r '.error // empty' 2>/dev/null) || msg=""
    code=$(printf '%s' "$out" | jq -r '.code // empty' 2>/dev/null) || code=""
    if [ "$json_output" = "true" ]; then printf '%s\n' "$out"; fi
    if [ -n "$msg" ]; then
      case "$code" in
        transport_unavailable)
          # Nothing is known about the skill: the control plane, not
          # OpenViking, failed to answer.
          echo "ob-skill: control plane did not answer — $msg" >&2
          ;;
        skill_stale_index)
          # Search lists the skill but OpenViking has no body for it: an
          # upstream inconsistency. A blind re-save or delete would not
          # recover the read and could destroy the only good copy.
          echo "ob-skill: stale index — $msg" >&2
          ;;
        *)
          case "$msg" in
            *"not found"* | *"Not found"*)
              echo "ob-skill: $msg (if this follows a save within seconds, OpenViking may still be indexing — retry shortly)" >&2
              ;;
            *)
              echo "ob-skill: $msg" >&2
              ;;
          esac
          ;;
      esac
      exit 1
    fi
    state=$(printf '%s' "$out" | jq -r '.state // (if .pending then "accepted" else "synced" end)' 2>/dev/null) || state="synced"
    if [ "$state" = "accepted" ]; then
      # The body below is the durable authored revision, not OpenViking's.
      echo "ob-skill: state=accepted (pending sync) — serving the durable accepted body; OpenViking synchronization continues automatically, do not re-save" >&2
      sync_status=$(printf '%s' "$out" | jq -r '.sync.status // empty' 2>/dev/null) || sync_status=""
      last=$(printf '%s' "$out" | jq -r '.sync.lastError // .syncError // empty' 2>/dev/null) || last=""
      case "$sync_status" in
        blocked)
          echo "ob-skill: sync=blocked — OpenViking rejected the revision; fix the body and save again" >&2
          ;;
        awaiting_confirmation)
          echo "ob-skill: sync=awaiting_confirmation — OpenViking took the write; its read-back is still catching up" >&2
          ;;
        retrying)
          # The diagnostic belongs to the last sync attempt only. It never
          # describes the accepted body, which is intact (#234).
          echo "ob-skill: sync=retrying — the last sync attempt failed; nothing was lost, the accepted body above is intact and is what the next successful attempt writes" >&2
          ;;
        *)
          echo "ob-skill: sync=in_progress" >&2
          ;;
      esac
      if [ -n "$last" ]; then
        printf 'ob-skill: last sync attempt: %s\n' "$last" >&2
      fi
    fi
    if [ "$json_output" != "true" ]; then
      printf '%s' "$out" | jq -r '"# " + .name + " — " + .description, "", .body'
    fi
    ;;
  save)
    [ -n "$name" ] && [ "$pos_count" -eq 1 ] && [ -n "$description" ] || { usage; exit 2; }
    content=$(read_body)
    body=$(jq -n --arg name "$name" --arg description "$description" \
      --arg body "$content" --arg scope "$scope" --arg project "$project_slug" \
      '{name: $name, description: $description, body: $body}
       + (if $scope != "" then {scope: $scope} else {} end)
       + (if $project != "" then {project: $project} else {} end)')
    out=$(request PUT /api/skills "$body")
    fail_on_error "$out"
    confirmed=$(printf '%s' "$out" | jq -r 'if .confirmed == false then "false" else "true" end' 2>/dev/null) || confirmed="true"
    pending=$(printf '%s' "$out" | jq -r 'if .pending == true then "true" else "false" end' 2>/dev/null) || pending="false"
    # state=synced: OpenViking returned the write. state=accepted: parked in
    # the control plane, readable now, syncing on read and wake.
    state=$(printf '%s' "$out" | jq -r '.state // (if (.pending // false) or .confirmed == false then "accepted" else "synced" end)' 2>/dev/null) || state="synced"
    if [ "$json_output" = "true" ]; then
      printf '%s\n' "$out"
      if [ -n "$group_label" ]; then assign_group "$name" "$group_label"; fi
      exit 0
    fi
    index_note=""
    if [ "$state" = "accepted" ] && [ "$pending" = "true" ]; then
      # OpenViking could not take the write (e.g. model quota): the skill
      # is parked in the control-plane pending store, reads back now, and
      # syncs on read/wake. It is saved — a retry would just re-park it.
      index_note=" — state=accepted (pending sync: the skill is stored durably, ob-skill get already returns it, and synchronization continues automatically; do not retry)"
    elif [ "$state" = "accepted" ]; then
      index_note=" — state=accepted (OpenViking is still indexing — ob-skill get may 404 for a few seconds; the write is durable, do not retry)"
    else
      index_note=" — state=synced (OpenViking confirmed the write)"
    fi
    if [ -n "$group_label" ]; then
      assign_group "$name" "$group_label"
      echo "saved $name (group: $group_label)$index_note"
    else
      echo "saved $name$index_note"
    fi
    ;;
  rename)
    [ -n "$name" ] && [ "$pos_count" -eq 2 ] || { usage; exit 2; }
    new_name="$old_name"
    rename_scope_q=$(scope_query "&")
    if [ -z "$rename_scope_q" ]; then
      rename_scope_q="&scope=personal"
    fi
    out=$(request GET "/api/skills?name=$(urlencode "$name")${rename_scope_q}")
    fail_on_error "$out"
    prev_description=$(printf '%s' "$out" | jq -r '.description')
    prev_body=$(printf '%s' "$out" | jq -r '.body')
    body=$(jq -n --arg name "$new_name" --arg description "$prev_description" \
      --arg body "$prev_body" --arg previousName "$name" \
      --arg scope "$scope" --arg project "$project_slug" \
      '{name: $name, description: $description, body: $body, previousName: $previousName}
       + (if $scope != "" then {scope: $scope} else {} end)
       + (if $project != "" then {project: $project} else {} end)')
    out=$(request PUT /api/skills "$body")
    fail_on_error "$out"
    echo "renamed $name to $new_name (group membership kept)"
    ;;
  delete)
    [ -n "$name" ] && [ "$pos_count" -eq 1 ] || { usage; exit 2; }
    body=$(jq -n --arg name "$name" --arg scope "$scope" --arg project "$project_slug" \
      '{name: $name}
       + (if $scope != "" then {scope: $scope} else {} end)
       + (if $project != "" then {project: $project} else {} end)')
    out=$(request DELETE /api/skills "$body")
    fail_on_error "$out"
    echo "deleted $name"
    ;;
  group)
    [ -n "$name" ] && [ "$pos_count" -eq 1 ] && [ -n "$group_label" ] || { usage; exit 2; }
    assign_group "$name" "$group_label"
    if [ "$group_label" = "none" ]; then
      echo "moved $name to Ungrouped"
    else
      echo "moved $name to group $group_label"
    fi
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    echo "unknown command: $cmd" >&2; usage; exit 2
    ;;
esac
