#!/bin/sh
# ob-plugin — search, install, publish, and maintain open-bot plugins.
# Talks to the open-bot control plane; never prints the auth token.
set -eu

BASE="${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}"
TOKEN="${OPEN_BOT_LLM_TOKEN:?OPEN_BOT_LLM_TOKEN is not set}"
CREATE_ROOT="${HOME}/plugins-create"
MANIFEST_FILE="open-bot.plugin.json"

usage() {
  cat >&2 <<'EOF'
Usage:
  ob-plugin new NAME --template react-dashboard|react-floating|react-fab|react-full|plain
  ob-plugin new NAME --template theme  # manifest-only appearance pack (also accepts init)
  ob-plugin new NAME --template provider-http|provider-adapter|provider-agent
  ob-plugin provider validate|discover|test|simulate DIR
                                      inspect declared models or test approved fixtures offline
  ob-plugin new NAME                 create a React dashboard in ~/plugins-create/NAME (use --template plain for plain TypeScript)
                                     (also adds it to the dashboard project list, plugins group)
  ob-plugin project DIR [--from SESSION]   verify or add a plugin checkout in the dashboard Projects list
                                     new/init and project link Capabilities to the current chat
                                     (--from SESSION when OPEN_BOT_SESSION_ID is unavailable)
  ob-plugin validate DIR [--json]    validate DIR/open-bot.plugin.json; the last line is the
                                       one outcome: valid | valid with warnings (exit 0) |
                                       rejected for publish: <reason> | unverified: <reason>
                                       (control plane unreachable) (exit 1); --json prints
                                       {valid, outcome, verdict, warnings[], errors[]} instead
  ob-plugin publish DIR [--yes] [--attach-asset]
                                       publish the plugin to the marketplace (repo + release must
                                       exist; --yes skips the non-TTY confirmation, so scripts
                                       don't need `yes |`; --attach-asset uploads
                                       <id>-<version>.tar.gz to the GitHub Release — automatic
                                       when >64 MiB for both stable and --dev publishes). Exit 0
                                       once the security review passes or lists a
                                       plugin as unreviewed; 3 while it is still running (waitable
                                       — poll with ob-plugin review); 1 when it failed or rejected
                                       the version. Passed versions install via CLI or dashboard;
                                       unreviewed versions require manual human confirmation
                                       in the open-bot Dashboard (Plugins → Marketplace).
  ob-plugin publish DIR --dev        staging loop for a dev-tag version: commit, push, force-move the
                                       v<tag> tag, clobber the release, publish, then reinstall pinned
                                       (--no-commit skips the git commit step; --attach-asset uploads
                                       <id>-<version>.tar.gz — automatic when >64 MiB)
   ob-plugin doctor DIR               pre-publish gate in one pass: manifest, payload budget, declared
                                      sources, repo + v<version> tag, UI build (32 MB cap), bun test;
                                      requires a complete CONFIG.md and warns on JavaScript and personal information
   ob-plugin council start DIR --from SESSION [--effort minimal|medium|high] [--new-request]
                                      each role needs 7, 8.5 or 10/10. Use --new-request only for a new dashboard task
   ob-plugin council continue DIR --from SESSION [--until-done]
                                      before edits, renew paused corrections on fresh user direction in the original chat
                                      --until-done allows further rounds with progress only when explicitly requested
   ob-plugin council finish DIR [--rebind ROLE=SESSION] [--resume] [--json]   verify scores before ob-thread council close NAME
   ob-plugin council resume DIR       rerun only missing or unapproved review roles for this revision
   ob-plugin council show DIR [--role ROLE] [--json]   read full reports or the stored receipt
   ob-plugin council history DIR [--json]   per-role scores and changes in recent rounds
   ob-plugin council test DIR         offline TypeScript and Bun diagnostics on a closed Security-approved revision
   ob-plugin council check DIR        verify closed approval for these exact files
   ob-plugin dev DIR [--port N]       preview the approved app, server or theme
   ob-plugin dev DIR --theme [--port N]  inspect theme components without running the plugin
   ob-plugin configure ID --plan [--workflow ID] [--session SESSION] --json
  ob-plugin configure ID --apply --if-current REV --stdin --json
  ob-plugin configure ID --request INPUT --session SESSION --json
  ob-plugin configure ID --pause|--resume --session SESSION --json
  ob-plugin verify ID [--session SESSION] --json   check installed outcomes (0 ready, 1 failed, 2 waiting)
  ob-plugin status ID                read installed status and Worker grant requirements without credentials
   ob-plugin test DIR                 static build report on the frozen, council-approved revision
                                      without running server.ts; no UI or page server returns
                                      mode "none" with a skipped reason (exit 0)
   ob-plugin review ID [--version X]  poll the marketplace security review for one version
                                      (exit 0 passed or unreviewed, 3 in flight, 1 failed or rejected)
   ob-plugin guard status ID          show the plugin's maintenance guard cron
  ob-plugin guard off ID             delete the plugin's maintenance guard cron (stop maintaining)
   ob-plugin search [QUERY]           search the marketplace
   ob-plugin info ID                  marketplace details for one plugin, with each version's review state
  ob-plugin install ID [--version X] [--yes]   install a reviewed marketplace plugin (--version takes semver or a dev tag like beta-1; under the manual policy --yes is the user's confirmation — show them the permission list first; unreviewed plugins cannot be installed by the agent and must be confirmed manually in the Dashboard → Plugins → Marketplace)
  ob-plugin install --path DIR [--yes]   install a local plugin directory (shows as (local); reinstall re-reads DIR)
  ob-plugin install-status OPERATION    inspect a saved install receipt without replaying the install
  ob-plugin list                     list installed plugins
  ob-plugin inspect ID               inspect an installed plugin's files, permissions, setup commands, and marketplace security status (for auditing unreviewed plugins)
  ob-plugin ask-trust ID --verdict trustworthy|untrustworthy --analysis TEXT [--reason TEXT]
                                     after analyzing an installed marketplace plugin, ask the user in the dashboard to confirm and publish their own community trust rating (humans confirm/edit in the UI; agents never vote directly)
  ob-plugin conflicts [--all]        resolved chat names and keys (--all: bindings, theme, dock and layout choices)
  ob-plugin overrides preview KEY CURRENT NAME   check a name or preference without saving
      Example: ob-plugin overrides preview file:.csv default stock-dashboard:inventory
  ob-plugin overrides set KEY CURRENT NAME       save and verify a free name
  ob-plugin overrides reset KEY CURRENT          use automatic naming
  ob-plugin overrides undo UNDO_ID               restore a previous name
  ob-plugin overrides history                    recent undoable changes
  ob-plugin outdated                 installed plugins with a newer marketplace version
  ob-plugin update ID [VERSION | --version X]   update an installed plugin
  ob-plugin services                 list declared service bindings and compatible providers
  ob-plugin dependencies ID | dependents ID | check | doctor --dependencies
  ob-plugin history ID | rollback ID [POINT]    review an earlier release
  install/update/rollback: --preview, --approve-plan DIGEST [--override]
      Review the exact changes first. --override also accepts incompatible versions.
  ob-plugin remove ID                uninstall a plugin
  ob-plugin enable ID | disable ID   toggle a plugin (disable pauses its cron jobs and unloads its skills)
  ob-plugin setup ID                 re-run a plugin's root setup commands (retry after a failure)
  ob-plugin page ID                  page-server status: port, health, pid, starting / alwaysOn (loopback 4740-4759 in this container)
  ob-plugin restart ID               restart a plugin's page server (the edit loop for dashboard pages)
  ob-plugin compat-test DIR|ID       run the sandboxed @open-bot/plugin-server compatibility check
  ob-plugin vendored find TEXT | list [--status approved|pending|blocked] | info NAME@VERSION | request NAME@VERSION [--path FILE]
  ob-plugin owner-token ID           owner proof for owner-only page routes: {port, base, ownerToken} — send as x-open-bot-owner-token on loopback calls
  ob-plugin owner-token ID --rotate  revoke the current owner token and mint a fresh one (restarts the page server)
  ob-plugin endpoint ID              public endpoint status: url, secured state, secret (raw)
  ob-plugin endpoint ID --verify     check the public endpoint from both sides: the origin serves this dashboard build, and the first exact public route answers the same status through the internet and through the control plane (a hit through the origin may wake a sleeping desktop and boots the page server; secured routes are checked internally only)
  ob-plugin endpoint ID url          print the endpoint URL (shareable public origin when the instance sets one)
  ob-plugin endpoint ID secret       print the raw secret (empty stdout + exit 1 when unset)
  ob-plugin endpoint ID secret VALUE set the secret (callers then send X-Open-Bot-Webhook-Secret or ?secret=)
  ob-plugin endpoint ID secret --generate   set a fresh random secret and print it
  ob-plugin endpoint ID secret clear   remove the secret (same as 'ob-plugin endpoint ID clear')
  ob-plugin endpoint ID clear        remove the secret (endpoint becomes public)
  ob-plugin settings ID [key=value]  show, set (KEY=value), or clear (KEY=)
                                     plugin settings
  ob-plugin guide ID                 print the plugin's CONFIG.md configuration guide
  ob-plugin vault ID                 list the plugin's vaultCreate slugs (hasKey only, never values)
  ob-plugin vault ID SLUG=value [--account ACCOUNT] [--url URL]
                                      fill or clear one of the plugin's vaultCreate slugs (write-only).
                                      For a value only the user holds, request it through
                                      'ob-secret request --operation plugin.store' instead.
                                      For approved Chrome keys use ob-secret plugin-save only.
                                      The user can also set these (and the
                                      plugin's vaultRead slugs) on the dashboard: Plugins tab ->
                                      Settings -> Vault keys
  ob-plugin issue ID TITLE [BODY]    file a GitHub issue on the plugin repo
  ob-plugin notify ID TITLE [BODY]   post a dashboard notification as an installed plugin (needs permissions.notifications)
  ob-plugin modal open ID MODAL [--data JSON] [--timeout MS] [--deferred] [--wait]
  ob-plugin modal status ID REQUEST [--wait]
  ob-plugin presence ID
  ob-plugin fab update ID BUTTON JSON | fab hide|show|reset ID BUTTON
    [--command ID] [--tag NAME] [--progress 0-100] before BODY; use -- before a literal flag
  ob-plugin comments ID              read marketplace discussion
  ob-plugin comment ID TEXT          post to marketplace discussion

Plugin layout (DIR):
  open-bot.plugin.json   the manifest (id, version, skills, personas, cron, tools, ...)
  README.md              shown on the marketplace page
  CONFIG.md              configuration guide for the installing agent: how to
                         configure the plugin (settings, vault
                         keys, walkthrough, verification). Installed to the
                         desktop as ~/.config/open-bot/plugin-<id>.CONFIG.md;
                         read it with `ob-plugin guide <id>` before configuring.

Publish checklist (run before ob-plugin publish):
  List plugin dependencies in the manifest and check matching passed releases with ob-plugin info ID.
  Review every revision first: ob-plugin council start DIR --from SESSION --effort LEVEL,
  then finish DIR, close the council, check DIR and test the approved files.
  cd ~/plugins-create/NAME
  git init -b main && git add -A && git commit -m "v1.0.0"
  gh repo create OWNER/NAME --public --source . --push
  gh release create v1.0.0 -R OWNER/NAME --notes "First release"
  ob-plugin publish ~/plugins-create/NAME

Staging a release (dev tags):
  Set the manifest version to a dev tag (e.g. "beta-1"), move the tag, publish,
  install pinned, stress-test, then bump to semver for the stable release:
  git tag -f vbeta-1 && git push -f origin vbeta-1
  ob-plugin publish ~/plugins-create/NAME
  ob-plugin install NAME --version beta-1
  Dev tags stay out of marketplace search; republishing the same tag overwrites
  it, and reinstalling the pinned version updates the install in place.

Local development (no publish):
  ob-plugin install --path ~/plugins-create/NAME
  The plugin appears in the installed list with (local) beside the name.
  Re-install from this command or the Plugins page re-reads that directory.
EOF
}

# A lost create response is ambiguous. Check the canonical folder before
# retrying a write, and never rename or repoint a user's existing project.
project_api() {
  curl -sS --connect-timeout 2 -m 5 -H "Authorization: Bearer $TOKEN" \
    "$@" "$BASE/api/projects" 2>/dev/null
}

ensure_plugin_project() (
  folder=$(realpath -e -- "$1") || exit 1
  slug=${folder##*/}
  if [ "${folder%/*}" != "$CREATE_ROOT" ] || [ ! -f "$folder/$MANIFEST_FILE" ] ||
     ! printf '%s' "$slug" | jq -Res 'test("^[A-Za-z0-9][A-Za-z0-9._-]{0,62}\\z")' >/dev/null; then
    echo "ob-plugin: expected a plugin checkout directly under ~/plugins-create/<slug>" >&2
    exit 1
  fi

  # A fresh scaffold can try the normal name immediately. For other
  # checkouts, read first so repeat installs normally make no writes.
  candidate=$slug
  writes=0
  reason="could not reach the control plane"
  while :; do
    if [ "$writes" -gt 0 ] || [ "$2" != new ]; then
      projects=$(project_api -X GET) || break
      if ! state=$(printf '%s' "$projects" | jq -er --arg path "$folder" --arg name "$slug" '
        if (.projects | type) != "array" then empty
        elif any(.projects[]; .id and .path == $path and .shared != true) then "linked"
        elif all(.projects[]; .name != $name) then "available"
        elif all(.projects[]; .name != ($name + " (plugin)")) then "alternate"
        else "conflict" end' 2>/dev/null); then
        detail=$(printf '%s' "$projects" | jq -c '.error | strings | .[:200]' 2>/dev/null) || detail=""
        reason=${detail:-"invalid project list"}
        break
      fi
      case "$state" in
        linked)
          echo "verified in the project list (plugins): $folder"
          exit 0 ;;
        available) candidate=$slug ;;
        alternate) candidate="$slug (plugin)" ;;
        conflict)
          echo "ob-plugin: both project names are in use. Choose another with ob-project add --path $folder --name NAME" >&2
          exit 1 ;;
        *) break ;;
      esac
      [ "$writes" -lt 2 ] || break
    fi

    body=$(jq -nc --arg path "$folder" --arg name "$candidate" '{path: $path, name: $name}')
    writes=$((writes + 1))
    reason="could not reach the control plane"
    if reply=$(project_api -X POST -H "content-type: application/json" -d "$body"); then
      if printf '%s' "$reply" | jq -e --arg path "$folder" \
        '.project.id and .project.path == $path' >/dev/null 2>&1; then
        echo "added to the project list (plugins): $candidate"
        exit 0
      fi
      error=$(printf '%s' "$reply" | jq -c '.error | strings | .[:200]' 2>/dev/null) || error=""
      reason=${error:-"unexpected project response"}
    fi
  done
  echo "ob-plugin: project entry not verified ($reason). Retry: ob-plugin project $folder" >&2
  exit 1
)

# This optional association never changes the thread's project. A failed
# display update must not fail a scaffold or repeat a project write.
link_creator_draft() (
  caller=${OPEN_BOT_SESSION_ID:-}
  session=${2:-$caller}
  [ -n "$session" ] || exit 0
  if [ -n "$caller" ] && [ "$caller" != "$session" ]; then
    echo "ob-plugin: Capabilities not linked: conflicting chat sessions" >&2
    exit 0
  fi
  folder=$(realpath -e -- "$1") || exit 0
  [ "${folder%/*}" = "$CREATE_ROOT" ] || exit 0
  body=$(jq -cn --arg slug "${folder##*/}" --arg session "$session" '{slug:$slug,session:$session}') || exit 0
  curl -fsS --connect-timeout 2 -m 8 -X POST -H "Authorization: Bearer $TOKEN" \
    -H "content-type: application/json" -d "$body" "$BASE/api/plugins/creator-capabilities" >/dev/null 2>&1 ||
    echo "ob-plugin: Capabilities unavailable. Run ob-plugin project DIR in the originating chat to reconnect." >&2
)

creator_body() {
  # Include only bounded regular files. Never follow a checkout link.
  guide=/dev/null
  directive=/dev/null
  for doc in CONFIG.md DIRECTIVE.md; do
    if [ -f "$dir/$doc" ] && [ ! -L "$dir/$doc" ] && [ "$(wc -c < "$dir/$doc")" -le 98000 ]; then
      case "$doc" in CONFIG.md) guide="$dir/$doc" ;; DIRECTIVE.md) directive="$dir/$doc" ;; esac
    fi
  done
  jq -c --rawfile guide "$guide" --rawfile directive "$directive" '
    if .manifest.worker then . else . + {creator:true,guide:$guide,directive:$directive} end'
}

request() {
  method="$1"
  path="$2"
  body="${3:-}"
  # Default 300s: installs can legitimately run minutes (skill indexing).
  # Short, deliberate writes pass their own timeout so a stalled desktop
  # surfaces as a clean error instead of a multi-minute silence.
  timeout="${4:-300}"
  attempt=0
  while :; do
    attempt=$((attempt + 1))
    if [ -n "$body" ] && [ "${#body}" -gt 64000 ]; then
      # A manifest plus both review documents can exceed the OS argument limit.
      if out=$(printf '%s' "$body" | curl -sS --connect-timeout 5 -m "$timeout" -X "$method" -H "Authorization: Bearer $TOKEN" \
        -H "content-type: application/json" --data-binary @- "$BASE$path" 2>&1); then rc=0; else rc=$?; fi
    elif [ -n "$body" ]; then
      if out=$(curl -sS --connect-timeout 5 -m "$timeout" -X "$method" -H "Authorization: Bearer $TOKEN" \
        -H "content-type: application/json" -d "$body" "$BASE$path" 2>&1); then rc=0; else rc=$?; fi
    else
      if out=$(curl -sS --connect-timeout 5 -m "$timeout" -X "$method" -H "Authorization: Bearer $TOKEN" \
        "$BASE$path" 2>&1); then rc=0; else rc=$?; fi
    fi
    [ "$rc" -eq 0 ] && { printf '%s' "$out"; return 0; }
    case "$method" in
      GET|HEAD) ;;
      *) echo "ob-plugin: delivery NOT confirmed; do not replay this mutation blindly" >&2; return 1 ;;
    esac
    if [ "$rc" -eq 28 ]; then
      echo "ob-plugin: control plane did not answer within ${timeout}s (timed out) — the desktop may be stalled; check the dashboard and retry" >&2
      return 1
    fi
    if [ "$attempt" -ge 4 ]; then
      echo "ob-plugin: control plane unreachable after $attempt attempts ($out)" >&2
      return 1
    fi
    sleep $((attempt * 2))
  done
}

# The caller learns its recovery id before any mutation. Poll only reads, with
# a short overall budget so outer tool/edge timeouts never hide the receipt.
install_request() {
  operation=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
  echo "ob-plugin: install receipt $operation — inspect: ob-plugin install-status $operation" >&2
  payload=$(printf '%s' "$1" | jq --arg id "$operation" '. + {operationId: $id}')
  if [ -n "${plan_digest:-}" ]; then
    payload=$(printf '%s' "$payload" | jq --arg digest "$plan_digest" --argjson override "${plan_override:-false}" '. + {confirm:true,dependencyDigest:$digest,override:$override}')
  elif [ "${plan_preview:-false}" = true ]; then
    payload=$(printf '%s' "$payload" | jq '. + {preview:true}')
  fi
  if result=$(request POST /api/plugins/install "$payload" 15); then
    if printf '%s' "$result" | jq -e 'type == "object" and (.operation == null) and (has("plugin") or has("error") or has("needsConfirm"))' >/dev/null 2>&1; then
      printf '%s' "$result"
      return 0
    fi
  else
    result='{}'
  fi
  deadline=$(( $(date +%s) + 10 ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    remaining=$(( deadline - $(date +%s) ))
    [ "$remaining" -gt 0 ] || break
    [ "$remaining" -le 5 ] || remaining=5
    # One read attempt here: the surrounding deadline owns retries.
    if status=$(curl -sS --connect-timeout 2 -m "$remaining" \
      -H "Authorization: Bearer $TOKEN" "$BASE/api/plugins/install-status/$operation" 2>/dev/null) && \
      printf '%s' "$status" | jq -e '.operation.id' >/dev/null 2>&1; then
      result="$status"
      state=$(printf '%s' "$result" | jq -r '.operation.state')
      [ "$state" = running ] || break
    fi
    sleep 1
  done
  if ! printf '%s' "$result" | jq -e '.operation.id' >/dev/null 2>&1; then
    result=$(jq -n --arg id "$operation" '{operation:{id:$id,state:"unknown",step:"acceptance_unverified"}}')
  fi
  printf '%s' "$result"
}

install_pending() {
  if printf '%s' "$1" | jq -e '.operation.state == "running" or .operation.state == "unknown"' >/dev/null 2>&1; then
    printf '%s\n' "$1" | jq .
    op=$(printf '%s' "$1" | jq -r '.operation.id')
    echo "ob-plugin: install completion is not verified — inspect: ob-plugin install-status $op (do not reinstall while running)" >&2
    exit 2
  fi
  if printf '%s' "$1" | jq -e '.operation.state == "failed" and .needsConfirm != true' >/dev/null 2>&1; then
    unreviewed_human_gate "$1"
    printf '%s\n' "$1" | jq .
    purchase_gate "$1"
    fail_on_error "$1"
    exit 1
  fi
}

# Non-fatal install warnings (e.g. an upstream skill-sync failure recorded by
# the control plane): the install completed, but the named part needs a retry.
warnings_warn() {
  printf '%s' "$1" | jq -r '([.plugin.warnings // [] | .[]] + (if (.warning | type) == "string" and (.warning | length) > 0 then [.warning] else [] end)) | unique | .[]' 2>/dev/null |
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    echo "ob-plugin: warning: $line" >&2
  done
}

# Unreviewed oversized plugins cannot be installed or updated by the desktop
# agent (control plane returns 403 code="human_only"). Surface the risk
# summary, community trust counts/warnings, and permissions so the user can
# review and install manually from the open-bot Dashboard.
unreviewed_human_gate() {
  if printf '%s' "$1" | jq -e '.code == "human_only" and .securityStatus == "unreviewed"' >/dev/null 2>&1; then
    echo "WARNING: this plugin has NOT been fully security reviewed (payload code exceeds the automated review size limit)."
    if printf '%s' "$1" | jq -e '.trust != null' >/dev/null 2>&1; then
      printf '%s' "$1" | jq -r '"community trust (v\(.trust.version)): \(.trust.trustworthy // 0) trustworthy, \(.trust.untrustworthy // 0) not trustworthy"'
      printf '%s' "$1" | jq -r '(.trust.recentReports // [])[:3][] | "  ! v\(.version) · \(.author): \(.reason)"'
    fi
    printf '%s' "$1" | jq -r '.permissions[]? | " - " + .'
    if printf '%s' "$1" | jq -e '.setupCommands | length > 0' >/dev/null 2>&1; then
      echo "setup commands (run as root in this desktop at install and on every desktop start):"
      printf '%s' "$1" | jq -r '.setupCommands[] | "   $ \(.)"'
    fi
    echo "ob-plugin: unreviewed plugins cannot be installed by the desktop agent — open the open-bot Dashboard (Plugins → Marketplace) to review the risk warning and install it yourself." >&2
    exit 2
  fi
}

# One compact line describing a non-JSON control-plane answer (an HTML error
# page from the edge, a truncated body) — read from stdin, never the markup
# itself.
non_json_digest() {
  tr '\n\r' '  ' | sed 's/<[^>]*>//g' | sed 's/  */ /g' | cut -c1-200
}

# Input is an array of full reports or diagnostics. Old receipts have no score.
council_reports() {
  jq -r '.[] |
    "[\(.role)] " +
    (if .score != null then "\(.score)/10 · target \(.target)/10 · " else "" end) +
    (.status // (if .approved then "approved" else "changes_requested" end)) +
    (if .reason then " · " + .reason + (if .detail then " (" + .detail + ")" else "" end) else "" end) +
    (if .messageId then " · msg=" + .messageId else "" end),
    ((.blockers // [])[] | "  required: " + .),
    ((.recommendations // [])[] as $change | (if .score != null then "  change: " else "  recommendation: " end) + $change),
    ((.checked // [])[] | "  checked: " + .),
    ((.unverified // [])[] | "  unverified: " + .)'
}

council_progress() {
  jq -r '.progress // empty |
    "Corrections used \(.corrections) · remaining \(.remaining) · consecutive stalls \(.stalled)",
    (if .continuation then "Continuation: \(.continuation)\(if .renewed then " · ready for corrections" else "" end)" else empty end),
    (if .renewable and .stop == null then "Finish the approved handoff. Further repairs need user direction and council continue before edits." else empty end),
    (.message // empty),
    (.findings // empty | to_entries[] |
      if .key == "truncated" then (if .value then "Finding list truncated" else empty end)
      elif (.value | length) > 0 then "\(.key): \(.value | join(", "))"
      else empty end)'
}

fail_on_error() {
  if printf '%s' "$1" | jq -e '.code == "dependency_plan" and .dependencyPlan.digest' >/dev/null 2>&1; then
    printf '%s' "$1" | jq '.dependencyPlan'
    printf '%s' "$1" | jq -r '.dependencyPlan | "Review permissions and setup with the user. Re-run with --approve-plan " + .digest + (if (.conflicts | length)>0 then " --override only if the user accepts the compatibility risk" else "" end)' >&2
    [ "${plan_preview:-false}" = true ] && exit 0
    exit 2
  fi
  msg=$(printf '%s' "$1" | jq -r 'if type == "object" then (.error // empty) else empty end' 2>/dev/null) || msg=""
  if [ -n "$msg" ]; then
    echo "ob-plugin: $msg" >&2
    printf '%s' "$1" | jq -c 'del(.progress.message)' | council_progress >&2 2>/dev/null || true
    # A refusal may say what to do next (an install refused on its review,
    # #314): one indented line per step, never a value the body carries.
    printf '%s' "$1" | jq -r 'if type == "object" then ((.next // [])[] | "  " + .) else empty end' >&2 2>/dev/null || true
    printf '%s' "$1" | jq -c '.diagnostics // []' | council_reports >&2 2>/dev/null || true
    exit 1
  fi  # Success responses are JSON documents — objects (the common case) or
  # arrays (e.g. GET /api/cron). Anything that does not parse as JSON (an
  # HTML error page from the edge, a truncated body) is a failure — print a
  # compact digest instead of echoing markup or feeding it to jq as a result.
  if ! printf '%s' "$1" | jq -e 'if type == "object" or type == "array" then true else empty end' >/dev/null 2>&1; then
    digest=$(printf '%s' "$1" | non_json_digest)
    echo "ob-plugin: control plane returned a non-JSON error page${digest:+: $digest}" >&2
    echo "  the edge/tunnel in front of $BASE may be failing — retry, or check marketplace status" >&2
    exit 1
  fi
}

# A security review can fail for reasons that say nothing about the plugin:
# the model call raised, ran out of tokens, or replied with no verdict. The
# marketplace retries those on its queue, and security.retry reports which
# pass failed on which attempt. Print ONE line for it — MODE=retrying while
# the failure is being retried, MODE=final once it ended in a terminal error
# — and nothing for any other state, so the existing output is unchanged.
# Returns 0 when a line was printed.
review_retry_note() {
  mode="$1" doc="$2" id="$3" version="$4"
  line=$(printf '%s' "$doc" | jq -r --arg mode "$mode" --arg id "$id" --arg version "$version" '
    def reason_text:
      if . == "exception" then "the model call raised an error"
      elif . == "tag" then "the release tag could not be fetched from GitHub"
      elif . == "empty" then "the model returned no content"
      elif . == "exhausted" then "the model exhausted its token budget before a verdict"
      elif . == "overloaded" then "the model service was overloaded"
      elif . == "timeout" then "the model call timed out"
      elif . == "upstream" then "the model service could not be reached"
      elif . == "registry" then "the npm registry could not be reached to verify a declared vendored file"
      else "the model reply carried no verdict" end;
    # A registry outage is a request of the review itself, not a model pass.
    def lead:
      if .reason == "registry" or .reason == "tag" then (.reason | reason_text)
      elif .pass == "review" then "review: \(.reason | reason_text)"
      else "\(.pass) pass: \(.reason | reason_text)" end;
    # The reviewer being down says nothing about the plugin; the marketplace
    # replays the review on a schedule (the detail names the wait).
    def unavailable: .stage == "call" and .reason != "registry" and .reason != "tag";
    def wait_text:
      if (.retryAfterSeconds | type) != "number" or .retryAfterSeconds <= 0 then ""
      elif .retryAfterSeconds >= 3600 then ", next attempt in \(.retryAfterSeconds / 3600 | floor) h"
      elif .retryAfterSeconds >= 60 then ", next attempt in \(.retryAfterSeconds / 60 | floor) min"
      else ", next attempt in \(.retryAfterSeconds) s" end;
    def hint:
      if . == "exhausted" then "payloads beyond the review window publish as unreviewed (users are warned). For a reviewed publish, stay within 250,000 characters per file, 500,000 total and 250,000 for the manifest, then republish a new version"
      else "republish to run the review again" end;
    .security.retry? // empty
    | select(if $mode == "final" then .final == true else .final != true end)
    | if $mode != "final" and unavailable then
        "ob-plugin: reviewer temporarily unavailable — retried automatically\(. | wait_text) (attempt \(.attempt) of \(.maxAttempts // 6) — \(.reason | reason_text)\(if .cause then " [\(.cause)]" else "" end)); poll again with: ob-plugin review \($id) --version \($version)"
      elif $mode == "final" then
        "ob-plugin: security review failed after \(.attempt) attempt(s) — \(. | lead)\(if .finishReason then " (finish_reason=\(.finishReason))" else "" end) — \(.reason | hint)"
      else
        "ob-plugin: review attempt \(.attempt) of \(.maxAttempts // 6) failed transiently — \(. | lead) — the marketplace retries it automatically; poll again with: ob-plugin review \($id) --version \($version)"
      end' 2>/dev/null) || return 1
  [ -n "$line" ] || return 1
  echo "$line" >&2
}

# Surface a failed page-server start from the install/update response. The
# default lifecycle is lazy — a fresh install reports attempted:false until
# the first dashboard/webhook request boots the server, which is not a
# failure. An always-on server is started by the install itself, so an
# attempted start that is not running is reported with its reason.
page_warn() {
  if printf '%s' "$1" | jq -e '.plugin.page and .plugin.page.attempted and (.plugin.page.running | not)' >/dev/null 2>&1; then
    reason=$(printf '%s' "$1" | jq -r '.plugin.page.error // "did not come up in time"')
    id=$(printf '%s' "$1" | jq -r '.plugin.pluginId')
    echo "ob-plugin: warning: page server is not running ($reason)" >&2
    if printf '%s' "$1" | jq -e '(.plugin.manifest | fromjson? | .dashboard.pages.alwaysOn) == true' >/dev/null 2>&1; then
      echo "  always-on: it is started by itself whenever the desktop is up — ob-plugin page $id says whether it is up or starting" >&2
    else
      echo "  see ~/.open-bot/pages/$id.log on this desktop, or ob-plugin restart $id to retry" >&2
    fi
  elif printf '%s' "$1" | jq -e '.plugin.page and (.plugin.page.attempted | not) and ((.plugin.manifest | fromjson? | .dashboard.pages) != null)' >/dev/null 2>&1; then
    id=$(printf '%s' "$1" | jq -r '.plugin.pluginId')
    echo "ob-plugin: page server is lazy — it starts on the first dashboard/webhook request (ob-plugin restart $id to boot now)" >&2
  fi
}

# Surface failed root setup commands from the install/update response. The
# install itself succeeds, but the plugin's setup did not run to completion —
# say so loudly instead of leaving the failure buried in the response JSON.
init_warn() {
  if printf '%s' "$1" | jq -e '.plugin.init != null and .plugin.init.ok == false' >/dev/null 2>&1; then
    id=$(printf '%s' "$1" | jq -r '.plugin.pluginId')
    detail=$(printf '%s' "$1" | jq -r '.plugin.init.output // ""' | tr '\n\r' '  ' | sed 's/  */ /g' | tail -c 300)
    echo "ob-plugin: warning: setup commands failed${detail:+: $detail}" >&2
    echo "  the plugin is installed but its root setup did not finish — re-run: ob-plugin setup $id (log: ~/.open-bot/plugin-init/$id.log)" >&2
  fi
}

# Report per-server MCP connect status from the install/update response. The
# control plane hot-connects each declared opencode.mcp server into the
# running OpenCode daemon, so "connected" means the tools are already usable
# in new threads; anything else says when the merged config loads.
mcp_warn() {
  printf '%s' "$1" | jq -r '.plugin.mcp // {} | to_entries[]? | "\(.key): \(.value)"' 2>/dev/null |
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    case "$line" in
      *": connected")
        echo "mcp: $line — tools are live in new threads" >&2
        ;;
      *asleep*)
        echo "ob-plugin: note: mcp $line" >&2
        ;;
      *)
        echo "ob-plugin: warning: mcp $line — a desktop restart retries it at boot" >&2
        ;;
    esac
  done
}

# Paid premium plugins: the install/update 402 carries the buy pointer.
# Agents cannot buy — stop with clear instructions instead of retrying.
purchase_gate() {
  if printf '%s' "$1" | jq -e '.needsPurchase == true' >/dev/null 2>&1; then
    price=$(printf '%s' "$1" | jq -r '.priceCents // empty' | awk '{printf "$%.2f", $1 / 100}')
    url=$(printf '%s' "$1" | jq -r '.checkoutUrl // "https://market.open-bot.app"')
    haskey=$(printf '%s' "$1" | jq -r '.hasMarketplaceKey // false')
    echo "ob-plugin: this is a premium plugin ($price one-time, lifetime license incl. updates)" >&2
    echo "  buying is a human step: purchase it at $url (sign in, Buy), then run this install again" >&2
    if [ "$haskey" != "true" ]; then
      echo "  installs of paid plugins also need the buyer's marketplace API key — ask them to paste it on the dashboard (Config → Plugins → Marketplace account → your key)" >&2
    fi
    exit 1
  fi
}

urlencode() {
  printf '%s' "$1" | jq -sRr @uri
}

# Security-review coverage windows, mirrored from packages/plugin-kit
# (REVIEW_* constants; the plugin-kit drift test asserts this text stays in
# sync). Payload text and manifest JSON past these windows are NOT reviewed:
# the marketplace fails the publish closed instead of silently truncating.
REVIEW_PAYLOAD_FILE_CHARS=250000
REVIEW_PAYLOAD_TOTAL_CHARS=500000
REVIEW_MANIFEST_CHARS=250000
REVIEW_TAR_PATH_MAX=99
# The control plane bundles dashboard.pages.ui into one HTML file at install
# and refuses a bundle past this many bytes (MAX_UI_BUNDLE_BYTES in
# apps/control/src/plugin-artifact.ts; the plugin-kit drift test pins both).
UI_BUNDLE_CAP_BYTES=33554432

dashboard_ui_check() {
  dashboard_dir=$(cd "$dir" && pwd -P) || return 1
  if jq -e '.dashboard.pages.uiRuntime == "react-v1"' "$dir/$MANIFEST_FILE" >/dev/null; then
    bun --install=disable --no-env-file --config=/opt/open-bot/empty-bunfig.toml /opt/open-bot/react-build.js "$dir" > "$work/build/ui.html"
  else
    : > "$work/empty-bunfig.toml"
    printf '{}\n' > "$work/empty-tsconfig.json"
    (cd "$work/build" && HOME="$work/build" bun build --compile --target=browser --no-install --no-macros --no-env-file --config="$work/empty-bunfig.toml" --tsconfig-override="$work/empty-tsconfig.json" "$dashboard_dir/$ui_entry" --outdir "$work/build")
  fi
}
# A payload this close to a window still publishes; the headroom warning says
# so before the next edit tips it over.
REVIEW_HEADROOM_PERCENT=80

# `ob-plugin validate` ends with exactly ONE outcome line — the last line on
# stdout, and the only place the words "valid" and "rejected" appear:
#   valid                            exit 0
#   valid with warnings              exit 0 (warnings are advisory)
#   rejected for publish: <reason>   exit 1
#   unverified: <reason>             exit 1 (only the control-plane check
#                                     failed: nothing local is wrong, the
#                                     manifest itself was not validated)
# Every check appends its findings to the files named by $errors and
# $warnings (one entry per line) instead of printing a verdict of its own, so
# the outcome is decided once, after everything ran. A check that finds a
# problem never says "valid" first: a receipt written from the text used to
# read "valid, exit 0" for a plugin the publish rejects (#297).
add_error() { printf '%s\n' "$1" >> "$errors"; }
add_warning() { printf '%s\n' "$1" >> "$warnings"; }
count_lines() { wc -l < "$1" | tr -d ' '; }

# Characters as the marketplace review counts them: UTF-16 code units of the
# decoded text (a JavaScript string's length). iconv -t UTF-16BE writes two
# bytes per unit; a file that is not valid UTF-8, or a host without iconv,
# falls back to the byte count, which is never smaller than the review's count.
file_chars() {
  chars=$(wc -c < "$1" | tr -d ' ')
  if command -v iconv >/dev/null 2>&1 && iconv -f UTF-8 -t UTF-16BE < "$1" > "$work/utf16" 2>/dev/null; then
    chars=$(( $(wc -c < "$work/utf16" | tr -d ' ') / 2 ))
  fi
  printf '%s' "$chars"
}

# Local pre-checks the control-plane validate cannot do (it never sees the
# checkout): every declared files[].source must exist on disk — a typo passes
# validate and only 404s at install, or worse, after the tag and release are
# cut — and payload/manifest sizes must fit the security-review windows, so
# the budget is known before a vendor bundle is inlined, not after. Window
# constants mirror packages/plugin-kit (REVIEW_*); the plugin-kit drift test
# asserts this text stays in sync. One record per declared source lands in
# $work/budget (state, source, bytes, chars, counted, declared —
# tab-separated); the findings append to $errors/$warnings and the scan never
# decides the outcome.
#
# A source that declares `vendored` is measured here and proved later
# (vendored_resolve): its bytes leave both windows only when the control
# plane shows them equal to the published npm file's (#292).
payload_scan() {
  dir="$1"
  file="$2"
  total_chars=0
  payload_files=0
  ui_entry=""
  : > "$work/budget"
  : > "$work/vendored"
  : > "$work/vendored.sent"
  : > "$work/vendored.unexempted"
  jq -r '[(.files // [])[] | .source] | .[]' "$file" > "$work/sources" 2>/dev/null || : > "$work/sources"
  while IFS= read -r source; do
    [ -n "$source" ] || continue
    segment_too_long=0
    printf '%s' "$source" | tr '/' '\n' | while IFS= read -r segment; do
      [ ${#segment} -le "$REVIEW_TAR_PATH_MAX" ] || exit 1
    done || segment_too_long=1
    if [ "$segment_too_long" -eq 1 ]; then
      add_error "files[] source \"$source\" has a path segment longer than $REVIEW_TAR_PATH_MAX chars — the review tarball cannot match it; shorten the path"
      continue
    fi
    if [ -L "$dir/$source" ]; then
      add_error "declared files[] source \"$source\" is a symlink — the release review and the installer refuse symlinks; ship a regular file"
      printf 'missing\t%s\t0\t0\t0\t0\n' "$source" >> "$work/budget"
      continue
    fi
    if [ ! -f "$dir/$source" ]; then
      add_error "declared files[] source \"$source\" is missing from the plugin directory — fix the spelling or add the file (the release review cannot read it, and the install would only 404 later)"
      printf 'missing\t%s\t0\t0\t0\t0\n' "$source" >> "$work/budget"
      continue
    fi
    bytes=$(wc -c < "$dir/$source" | tr -d ' ')
    chars=$(file_chars "$dir/$source")
    # CONFIG.md is reviewed as the config guide, outside both payload windows.
    counted=0
    declared=0
    if [ "$source" != "CONFIG.md" ]; then
      counted=1
      # Whatever the entry declares — an object or not: a malformed
      # declaration is still a claim, and is named as one.
      vendored=$(jq -c --arg s "$source" \
        '[(.files // [])[] | select(.source == $s) | .vendored | select(. != null)]
         | if length == 0 then empty else .[0] end' \
        "$file" 2>/dev/null || true)
      if [ -n "$vendored" ]; then
        # Counted until the control plane proves it: the per-file check and
        # the totals wait for that answer.
        declared=1
        vendored_record "$dir" "$source" "$vendored" "$bytes" "$chars"
      else
        payload_count "$source" "$chars"
      fi
    fi
    printf 'ok\t%s\t%s\t%s\t%s\t%s\n' "$source" "$bytes" "$chars" "$counted" "$declared" >> "$work/budget"
  done < "$work/sources"
  # Compact and key-sorted: the length the control plane enforces is
  # JSON.stringify(manifest), and a pretty-printed copy over-counts it.
  jq -cS . "$file" > "$work/manifest.json" 2>/dev/null || : > "$work/manifest.json"
  manifest_chars=$(file_chars "$work/manifest.json")
  if [ "$manifest_chars" -gt "$REVIEW_MANIFEST_CHARS" ]; then
    add_error "open-bot.plugin.json is $manifest_chars chars; the security-review window is $REVIEW_MANIFEST_CHARS — trim skills/personas/tools/cron content"
  fi
  ui_entry=$(jq -r 'if type == "object" then (.dashboard.pages.ui // empty) else empty end' "$file" 2>/dev/null || true)
}

# The per-file window for one payload that counts, and the totals it joins.
# A third argument says why a file that declares `vendored` counts: a
# window it breaks names it, since a publish may print that line alone.
payload_count() {
  pc_source="$1"
  pc_chars="$2"
  pc_why="${3:-}"
  if [ "$pc_chars" -gt "$REVIEW_PAYLOAD_FILE_CHARS" ]; then
    add_warning "payload file \"$pc_source\" is $pc_chars chars (past the $REVIEW_PAYLOAD_FILE_CHARS-char automated security-review window per file) — publish will list this version as unreviewed so users are warned and install at their own risk; split or vendor it to get full automated review${pc_why:+ ($pc_why)}"
  elif [ $((pc_chars * 100)) -ge $((REVIEW_PAYLOAD_FILE_CHARS * REVIEW_HEADROOM_PERCENT)) ]; then
    add_warning "payload file \"$pc_source\" is at $((pc_chars * 100 / REVIEW_PAYLOAD_FILE_CHARS))% of the $REVIEW_PAYLOAD_FILE_CHARS-char per-file security-review window ($((REVIEW_PAYLOAD_FILE_CHARS - pc_chars)) chars left)"
  fi
  total_chars=$((total_chars + pc_chars))
  payload_files=$((payload_files + 1))
}

# The total window, once every payload that counts is known — a vendored file
# joins the total here when its proof did not hold.
payload_total_check() {
  # A declared vendored file that was not exempted is named in a total it
  # breaks.
  total_why=""
  if [ -s "$work/vendored.unexempted" ]; then
    total_why=" ($(awk 'BEGIN { ORS = "" } { print (NR > 1 ? "; " : "") $0 }' "$work/vendored.unexempted"))"
  fi
  if [ "$total_chars" -gt "$REVIEW_PAYLOAD_TOTAL_CHARS" ]; then
    add_warning "payload files total $total_chars chars (past the $REVIEW_PAYLOAD_TOTAL_CHARS-char automated security-review window) — publish will list this version as unreviewed so users are warned and install at their own risk; trim or vendor payloads to get full automated review$total_why"
  elif [ "$payload_files" -gt 0 ] && [ $((total_chars * 100)) -ge $((REVIEW_PAYLOAD_TOTAL_CHARS * REVIEW_HEADROOM_PERCENT)) ]; then
    add_warning "payload files total $total_chars chars is at $((total_chars * 100 / REVIEW_PAYLOAD_TOTAL_CHARS))% of the $REVIEW_PAYLOAD_TOTAL_CHARS-char total security-review window ($((REVIEW_PAYLOAD_TOTAL_CHARS - total_chars)) chars left)"
  fi
}

# One declared source as it stands ($work/vendored.sent, one JSON object per
# line): its declaration, the digest this machine measured, and `problem`
# when the entry itself is wrong — a declaration that is not an object with
# string name, version and path, or a file whose sha256 could not be
# computed. Such an entry is not sent: it is an error that names it, and the
# file is counted with its measured chars. JSON, not tab-separated: an empty
# field must not move the others.
vendored_record() {
  vr_source="$2"
  vr_declaration="$3"
  vr_problem=""
  if ! printf '%s' "$vr_declaration" |
    jq -e 'type == "object" and (.name | type == "string") and (.version | type == "string") and (.path | type == "string")' >/dev/null 2>&1; then
    vr_problem="the vendored declaration is not an object with a string name, version and path"
    vr_declaration='{"name":"","version":"","path":""}'
  fi
  vr_digest=$(sha256sum -- < "$1/$vr_source" 2>/dev/null | cut -d ' ' -f1 || true)
  printf '%s' "$vr_digest" | grep -Eq '^[0-9a-f]{64}$' || {
    vr_digest=""
    [ -n "$vr_problem" ] || vr_problem="its sha256 could not be computed on this machine (sha256sum)"
  }
  jq -nc --arg source "$vr_source" --argjson declaration "$vr_declaration" \
    --arg sha256 "$vr_digest" --arg problem "$vr_problem" \
    --argjson bytes "$4" --argjson chars "$5" \
    '{ source: $source, name: $declaration.name, version: $declaration.version, path: $declaration.path,
       sha256: (if $sha256 == "" then null else $sha256 end),
       problem: (if $problem == "" then null else $problem end),
       bytes: $bytes, chars: $chars }' >> "$work/vendored.sent"
}

# The proofs the control plane is asked for, written to
# $work/vendored.request as one JSON array: one entry per declared file
# whose digest this machine computed, numbered from 0 across the entries
# that are sent — the position each verdict is read back at. A file that is
# not sent (a malformed declaration, a digest that could not be computed)
# takes no number, so it never moves another file's.
vendored_requests() {
  jq -s '
    [ .[] | select(.sha256 != null and .problem == null) ]
    | [ to_entries[] | { index: .key, name: .value.name, version: .value.version,
        path: .value.path, sha256: .value.sha256 } ]
  ' "$work/vendored.sent" > "$work/vendored.request" 2>/dev/null || echo "[]" > "$work/vendored.request"
}

# The first 16 hex characters of a digest: enough to recognize a file,
# short enough for one table row.
short_digest() { printf '%.16s' "$1"; }

# A verified file leaves the budget: its record's counted column goes to 0.
# The source reaches awk through the environment, as written.
budget_uncount() {
  BUDGET_SOURCE="$1" awk -F '\t' -v OFS='\t' \
    '$2 == ENVIRON["BUDGET_SOURCE"] { $5 = 0 } { print }' \
    "$work/budget" > "$work/budget.next" && mv "$work/budget.next" "$work/budget"
}

# Applies the control plane's verdicts to the files that declare `vendored`
# (#292). Only `verified` proves a file, and only when the answer sits at the
# entry's own index, names its declaration, and carries the digest that was
# sent: anything else counts the file as the ordinary payload it then is — a
# `mismatch` is an error, a proof that could not be made a warning — with the
# per-file check an undeclared payload gets. $1 is the control plane's
# answer file, or "" when there is none; $2, when given, replaces the reason
# of an unproven entry (doctor proves nothing and says so). One JSON object
# per declared source lands in $work/vendored.
vendored_resolve() {
  vendored_answer="$1"
  vendored_unproven="${2:-}"
  [ -s "$work/vendored.sent" ] || return 0
  : > "$work/vendored"
  : > "$work/vendored.unexempted"
  jq -c '.' "$work/vendored.sent" > "$work/vendored.each" 2>/dev/null || : > "$work/vendored.each"
  v_next_index=0
  while IFS= read -r v_entry; do
    v_field() { printf '%s' "$v_entry" | jq -r "$1"; }
    v_source=$(v_field '.source')
    v_name=$(v_field '.name')
    v_version=$(v_field '.version')
    v_path=$(v_field '.path')
    v_sha256=$(v_field '.sha256 // ""')
    v_problem=$(v_field '.problem // ""')
    v_chars=$(v_field '.chars')
    # Where its verdict is read back: the position its own request entry was
    # sent at (numbered sequentially across sent entries), and nothing when it
    # was not sent.
    v_index=""
    if [ -n "$v_sha256" ] && [ -z "$v_problem" ]; then
      v_index="$v_next_index"
      v_next_index=$((v_next_index + 1))
    fi
    v_state="unproven"
    v_published=""
    v_published_at=""
    v_detail="$vendored_unproven"
    approval=""
    verdict=""
    if [ -n "$v_problem" ]; then
      v_detail="$v_problem"
    elif [ -n "$vendored_unproven" ]; then
      v_detail="$vendored_unproven"
    elif [ -z "$v_index" ]; then
      v_detail="its digest was not sent, so the control plane did not check it"
    # Only an answer whose manifest check passed carries verdicts: a failed
    # check proves nothing, whatever else it says.
    elif [ -n "$vendored_answer" ] && jq -e 'type == "object" and .ok == true' "$vendored_answer" > /dev/null 2>&1; then
      v_has_vendored=$(jq -r 'if (.vendored | type) == "array" then "yes" else "no" end' "$vendored_answer" 2>/dev/null || printf 'no')
      verdict=$(jq -c --argjson index "$v_index" \
        'if (.vendored | type) == "array" and ($index < (.vendored | length)) then .vendored[$index] else empty end' \
        "$vendored_answer" 2>/dev/null || true)
      if [ -n "$verdict" ] && printf '%s' "$verdict" | jq -e 'type == "object"' > /dev/null 2>&1; then
        v_field() { printf '%s' "$verdict" | jq -r "$1"; }
        v_state=$(v_field 'if (.state | type) == "string" then .state else "unavailable" end')
        # A state this CLI does not know is never read as a pass.
        case "$v_state" in
          verified|mismatch|unavailable) ;;
          *) v_state="unavailable" ;;
        esac
        v_published=$(v_field 'if (.sha256 | type) == "string" then .sha256 else "" end')
        v_published_at=$(v_field 'if (.publishedAt | type) == "string" then .publishedAt else "" end')
        # A reason is a string on one line, whatever else the answer put
        # in its place (an object, an array, a number).
        v_detail=$(v_field 'if (.detail | type) == "string" then (.detail | gsub("[\\t\\r\\n]+"; " ")) else "" end')
        approval=$(v_field '.approval // ""')
        if [ "$v_state" = unavailable ] && [ "$(v_field '.permanent == true')" = true ]; then
          add_error "$v_source: $v_detail — remove the vendored declaration or supply a verifiable published file"
        fi
        case "$approval" in
          approved) add_warning "$v_source approved — ob-plugin publish" ;;
          blocked|mismatch) add_error "$v_source $approval — ob-plugin vendored info $v_name@$v_version" ;;
          pending|unknown) add_warning "$v_source $approval — ob-plugin vendored info $v_name@$v_version" ;;
          unreviewed|error) add_warning "$v_source $approval — ob-plugin vendored request $v_name@$v_version --path $v_path" ;;
        esac
        if [ "$(v_field 'if (.name | type) == "string" then .name else "" end')" != "$v_name" ] || \
           [ "$(v_field 'if (.version | type) == "string" then .version else "" end')" != "$v_version" ] || \
           [ "$(v_field 'if (.path | type) == "string" then .path else "" end')" != "$v_path" ]; then
          v_state="unavailable"
          v_published=""
          v_detail="the control plane's answer at index $v_index is about another declaration"
        elif { [ "$v_state" = "verified" ] || [ "$v_state" = "mismatch" ]; } && [ -z "$v_published" ]; then
          v_state="unavailable"
          v_detail="the control plane's answer named no digest"
        elif [ "$v_state" = "verified" ] && [ "$v_published" != "$v_sha256" ]; then
          # A pass for another digest than the one sent proves nothing here.
          v_state="unavailable"
          v_published=""
          v_detail="the control plane verified a different digest than the one this file has"
        fi
        if [ "$v_state" != "verified" ] && [ -z "$v_detail" ]; then
          v_detail="the control plane's answer said no more"
        fi
      elif [ -n "$verdict" ]; then
        v_state="unavailable"
        v_detail="the control plane's answer at index $v_index is not an object"
      elif [ "$v_has_vendored" = "yes" ]; then
        v_state="unavailable"
        v_detail="the control plane returned no verdict at index $v_index"
      else
        v_detail="this control plane does not verify vendored files (no \"vendored\" in its answer) — update it, then validate again"
      fi
    elif [ -n "$vendored_answer" ] && jq -e 'type == "object" and .ok == false' "$vendored_answer" > /dev/null 2>&1; then
      v_detail="the control plane's manifest check did not pass, so it was not proved"
    elif [ -z "$vendored_answer" ] || ! jq -e 'type == "object"' "$vendored_answer" > /dev/null 2>&1; then
      v_detail="the control plane gave no answer to prove it with"
    else
      # An answer that is not a validation — a refusal that names its cause.
      v_detail="the control plane's answer was no validation, so the file was not proved"
    fi
    v_claim="files[] \"$v_source\" declares vendored $v_name@$v_version $v_path"
    # A malformed declaration has no package, version or path to name.
    [ -n "$v_name" ] || v_claim="files[] \"$v_source\" declares vendored"
    v_counted=1
    # Why the file still counts, for a window it breaks: its declaration,
    # and what became of it.
    v_what="declares vendored"
    [ -z "$v_name" ] || v_what="declares vendored $v_name@$v_version $v_path"
    case "$v_state" in
      verified)
        v_why=""
        ;;
      mismatch)
        v_why="$v_what, but its bytes differ from the published file"
        ;;
      unavailable)
        v_why="$v_what, which the control plane could not verify: $v_detail"
        ;;
      *)
        v_why="$v_what, which was not proved: $v_detail"
        ;;
    esac
    [ -z "$v_why" ] || printf '%s\n' "$v_why" >> "$work/vendored.unexempted"
    case "$v_state" in
      verified)
        budget_uncount "$v_source"
        v_counted=0
        ;;
      mismatch)
        add_error "$v_claim, but its bytes differ from the published file (sha256 $(short_digest "$v_sha256") here, $(short_digest "$v_published") published) — the declaration claims unmodified bytes: remove \"vendored\" from the entry or restore the published file"
        payload_count "$v_source" "$v_chars" "$v_why"
        ;;
      unavailable)
        add_warning "$v_claim, which could not be verified ($v_detail) — the publish counts this file against the security-review windows"
        payload_count "$v_source" "$v_chars" "$v_why"
        ;;
      *)
        # The cause leads; the window the file then breaks follows it.
        if [ -n "$v_problem" ]; then
          add_error "$v_claim, but $v_detail — the declaration cannot be proved, and the publish counts this file against the security-review windows"
        else
          add_warning "$v_claim, which was not proved ($v_detail) — the publish counts this file against the security-review windows"
        fi
        payload_count "$v_source" "$v_chars" "$v_why"
        ;;
    esac
    jq -nc --arg source "$v_source" --arg name "$v_name" --arg version "$v_version" \
      --arg path "$v_path" --arg sha256 "$v_sha256" --arg state "$v_state" \
      --arg published "$v_published" --arg publishedAt "$v_published_at" \
      --arg detail "$v_detail" --arg approval "$approval" --argjson counted "$v_counted" \
      '{ source: $source, name: $name, version: $version, path: $path,
         sha256: (if $sha256 == "" then null else $sha256 end), state: $state,
         publishedSha256: (if $published == "" then null else $published end),
         publishedAt: (if $publishedAt == "" then null else $publishedAt end),
          detail: (if $detail == "" then null else $detail end), counted: ($counted == 1) } + (if $approval == "" then {} else {approval:$approval} end)' \
      >> "$work/vendored"
  done < "$work/vendored.each"
}

# The budget row of a source that declares `vendored`: the claim and its
# digest when the control plane verified it, an ordinary payload's row with
# the reason it still counts when it did not.
vendored_row() {
  vr_source="$1"
  vr_chars="$2"
  vr_counted="$3"
  v_entry=$(jq -c --arg source "$vr_source" 'select(.source == $source)' "$work/vendored" 2>/dev/null | head -n 1)
  if [ -z "$v_entry" ]; then
    budget_row "$vr_source" "$vr_chars" "$REVIEW_PAYLOAD_FILE_CHARS"
    return 0
  fi
  v_field() { printf '%s' "$v_entry" | jq -r "$1"; }
  if [ "$vr_counted" = "0" ]; then
    printf '  %-46s %10s  %12s  %s\n' "$vr_source" "$vr_chars" "not counted" \
      "(vendored $(v_field '.name')@$(v_field '.version') $(v_field '.path'), sha256 $(short_digest "$(v_field '.sha256 // ""')")…)"
    return 0
  fi
  budget_row "$vr_source" "$vr_chars" "$REVIEW_PAYLOAD_FILE_CHARS"
  case "$(v_field '.state')" in
    mismatch) v_reason="the bytes differ from the published file (sha256 $(short_digest "$(v_field '.sha256 // ""')") here, $(short_digest "$(v_field '.publishedSha256 // ""')") published)" ;;
    *) v_reason="not verified: $(v_field '.detail // "the control plane'"'"'s answer said no more"')" ;;
  esac
  # A malformed declaration has no package, version or path to name.
  v_label="declared vendored"
  if [ -n "$(v_field '.name // ""')" ]; then
    v_label="declared vendored $(v_field '.name')@$(v_field '.version') $(v_field '.path')"
  fi
  printf '  %-46s %10s  %12s  %s\n' "" "" "counted" "($v_label — $v_reason)"
}

# One row of the size budget: label, measured chars, the window it is held
# to, and what is left of it.
budget_row() {
  row_label="$1"
  row_chars="$2"
  row_window="$3"
  row_room=$((row_window - row_chars))
  if [ "$row_room" -lt 0 ]; then
    row_room="over by $((-row_room))"
  fi
  printf '  %-46s %10s  %12s  %12s\n' "$row_label" "$row_chars" "/ $row_window" "$row_room"
}

# The size budget, measured on disk before anything is built: each declared
# files[] source against the per-file window, their total against the total
# window, the manifest against its own, and the dashboard bundle cap the
# installer enforces after its build.
budget_table() {
  if [ -s "$work/budget" ]; then
    echo "size budget — declared files[] sources measured on disk, before any build (chars are counted as the security review counts them):"
    printf '  %-46s %10s  %12s  %12s\n' "file" "chars" "window" "headroom"
    tab="$(printf '\t')"
    while IFS="$tab" read -r state source bytes chars counted declared; do
      if [ "$state" != "ok" ]; then
        printf '  %-46s %10s  %12s  %12s\n' "$source" "missing" "" ""
      elif [ "$declared" = "1" ]; then
        vendored_row "$source" "$chars" "$counted"
      elif [ "$counted" = "1" ]; then
        budget_row "$source" "$chars" "$REVIEW_PAYLOAD_FILE_CHARS"
      else
        printf '  %-46s %10s  %12s  %12s\n' "$source" "$chars" "not counted" "(config guide)"
      fi
    done < "$work/budget"
    budget_row "payload total ($payload_files files)" "$total_chars" "$REVIEW_PAYLOAD_TOTAL_CHARS"
  else
    echo "size budget — no files[] payloads declared (per-file window $REVIEW_PAYLOAD_FILE_CHARS chars, total window $REVIEW_PAYLOAD_TOTAL_CHARS)"
  fi
  budget_row "open-bot.plugin.json (sorted, compact)" "$manifest_chars" "$REVIEW_MANIFEST_CHARS"
  if [ -n "$ui_entry" ]; then
    printf '  %-46s %10s  %12s  %s\n' "ui bundle (built from $ui_entry)" "-" "$UI_BUNDLE_CAP_BYTES bytes" "measured after the build"
  fi
}

# The same budget as one JSON value (--json): the scan's records plus the
# windows they are held to, so a caller never re-derives them.
budget_json() {
  jq -Rn '
    [ inputs
      | split("\t")
      | {
          state: .[0],
          source: .[1],
          bytes: (.[2] | tonumber),
          chars: (.[3] | tonumber),
          counted: (.[4] == "1"),
          vendored: (.[5] == "1"),
        } ]' "$work/budget" > "$work/budget.files.json" 2>/dev/null \
    || echo "[]" > "$work/budget.files.json"
  # What the control plane answered for each declared file, and whether the
  # file counts: only a `verified` that matched the digest sent does.
  jq -s '.' "$work/vendored" > "$work/budget.vendored.json" 2>/dev/null \
    || echo "[]" > "$work/budget.vendored.json"
  jq -n \
    --slurpfile files "$work/budget.files.json" \
    --slurpfile vendored "$work/budget.vendored.json" \
    --argjson totalChars "$total_chars" \
    --argjson manifestChars "$manifest_chars" \
    --argjson bundleBytes "${bundle_bytes:-null}" \
    --arg uiEntry "$ui_entry" \
    --argjson perFileWindow "$REVIEW_PAYLOAD_FILE_CHARS" \
    --argjson totalWindow "$REVIEW_PAYLOAD_TOTAL_CHARS" \
    --argjson manifestWindow "$REVIEW_MANIFEST_CHARS" \
    --argjson uiBundleCap "$UI_BUNDLE_CAP_BYTES" \
    --argjson headroomPercent "$REVIEW_HEADROOM_PERCENT" \
    '{
       perFileWindowChars: $perFileWindow,
       totalWindowChars: $totalWindow,
       manifestWindowChars: $manifestWindow,
       uiBundleCapBytes: $uiBundleCap,
       headroomWarnPercent: $headroomPercent,
       files: $files[0],
       vendored: $vendored[0],
       totalChars: $totalChars,
       manifestChars: $manifestChars,
       uiBundleBytes: $bundleBytes,
       uiEntry: (if $uiEntry == "" then null else $uiEntry end),
     }'
}

# The measured dashboard bundle against the installer's cap (text mode).
bundle_line() {
  [ -n "$bundle_bytes" ] || return 0
  room=$((UI_BUNDLE_CAP_BYTES - bundle_bytes))
  if [ "$room" -lt 0 ]; then
    echo "ui build: built — bundle $bundle_bytes bytes of $UI_BUNDLE_CAP_BYTES (over by $((-room)))"
  else
    echo "ui build: ok — bundle $bundle_bytes bytes of $UI_BUNDLE_CAP_BYTES (headroom $room)"
  fi
}

[ $# -ge 1 ] || { usage; exit 2; }
cmd="$1"
shift
plan_preview=false
plan_override=false
plan_digest=""
if [ "$cmd" = doctor ] && [ "${1:-}" = --dependencies ]; then cmd=check; shift; fi

review_check() {
  review_path=$(realpath -e -- "$1") || exit 1
  review_body=$(jq -cn --arg path "$review_path" --arg purpose "${2:-install}" \
    '{action:"check",path:$path} + (if $purpose == "author" then {purpose:"author"} else {} end)')
  review_result=$(request POST /api/plugins/council "$review_body" 60) || exit 1
  fail_on_error "$review_result"
  if ! printf '%s' "$review_result" | jq -e '.approved == true and (.revision | test("^[0-9a-f]{64}$"))' >/dev/null; then
    echo 'ob-plugin: no verified council approval; run ob-plugin council start DIR --from SESSION --effort LEVEL' >&2
    exit 1
  fi
}

interaction() {
  reply=$(request POST /api/plugins/interactions "$1" 10) || exit 1
  fail_on_error "$reply"
}

validate_plan_options() {
  if [ -n "$plan_digest" ]; then
    [ "$plan_preview" = false ] && printf '%s' "$plan_digest" | grep -Eq '^[a-f0-9]{64}$' || { usage; exit 2; }
  elif [ "$plan_override" = true ]; then
    echo "ob-plugin: --override requires --approve-plan DIGEST" >&2
    exit 2
  fi
}

case "$cmd" in
  configure|verify)
    exec bun --no-env-file --install=disable --config=/opt/open-bot/empty-bunfig.toml /opt/open-bot/plugin-configure.js "$cmd" "$@"
    ;;
  provider)
    [ $# -eq 2 ] && [ -f "$2/$MANIFEST_FILE" ] || { usage; exit 2; }
    case "$1" in
      validate) exec "$0" validate "$2" ;;
      test|simulate) exec "$0" council test "$2" ;;
      discover)
        jq -e '[.providers[]|{id,kind,protocol,models:[.models[]?.id],discovery}]' "$2/$MANIFEST_FILE"
        echo "For live discovery, authorize the destination in Config → Providers and choose Discover models." >&2 ;;
      *) usage; exit 2 ;;
    esac
    ;;
  presence)
    [ $# -eq 1 ] || { usage; exit 2; }
    interaction "$(jq -cn --arg pluginId "$1" '{op:"presence",pluginId:$pluginId}')"
    printf '%s\n' "$reply"
    ;;
  fab)
    case "${1:-}:$#" in
      update:4) patch=$4 ;;
      hide:3) patch='{"visible":false}' ;;
      show:3) patch='{"visible":true}' ;;
      reset:3) patch='{"reset":true}' ;;
      *) usage; exit 2 ;;
    esac
    payload=$(jq -cn --arg pluginId "$2" --arg id "$3" --argjson patch "$patch" \
      '{op:"update",pluginId:$pluginId,id:$id,patch:$patch}') || exit 2
    interaction "$payload"
    printf '%s\n' "$reply"
    ;;
  modal)
    [ $# -ge 3 ] || { usage; exit 2; }
    verb=$1 plugin=$2 target=$3
    shift 3
    wait=false deferred=false data='' ms=''
    while [ $# -gt 0 ]; do
      case "$1" in
        --wait) wait=true ;;
        --deferred) deferred=true ;;
        --data) [ -n "${2:-}" ] || exit 2; data=$2; shift ;;
        --timeout) [ -n "${2:-}" ] || exit 2; ms=$2; shift ;;
        *) usage; exit 2 ;;
      esac
      shift
    done
    case "$verb" in
      open)
        payload=$(jq -cn --arg pluginId "$plugin" --arg id "$target" --argjson deferred "$deferred" \
          --arg data "$data" --arg ms "$ms" '{op:"open",pluginId:$pluginId,id:$id,deferred:$deferred}
          + (if $ms=="" then {} else {timeout:($ms|tonumber)} end)
          + (if $data=="" then {} else {data:($data|fromjson)} end)') || exit 2
        interaction "$payload"
        target=$(printf '%s' "$reply" | jq -er '.requestId | strings | select(length>0)') || exit 1
        if [ "$wait" = false ]; then printf '%s\n' "$reply"; exit 0; fi
        echo "ob-plugin: resume with ob-plugin modal status $plugin $target" >&2
        ;;
      status) [ -z "$data$ms" ] && [ "$deferred" = false ] || exit 2 ;;
      *) usage; exit 2 ;;
    esac
    payload=$(jq -cn --arg pluginId "$plugin" --arg requestId "$target" '{op:"result",pluginId:$pluginId,requestId:$requestId}')
    deadline=$(($(date +%s) + 86405))
    while :; do
      interaction "$payload"
      status=$(printf '%s' "$reply" | jq -er '.status') || exit 1
      case "$status" in
        submitted|dismissed|expired) break ;;
        pending) [ "$wait" = true ] || break ;;
        *) exit 1 ;;
      esac
      [ "$(date +%s)" -lt "$deadline" ] || exit 1
      sleep 1
    done
    printf '%s\n' "$reply"
    ;;
  dev|test)
    [ -d "${1:-}" ] || { usage; exit 2; }
    dir=$1
    shift
    studio=
    if [ "$cmd" = dev ] && [ "${1:-}" = --theme ]; then
      studio=--theme
      shift
    fi
    if [ "$#" -ne 0 ]; then
      [ "$cmd" = dev ] && [ "$#" -eq 2 ] && [ "$1" = --port ] || { usage; exit 2; }
      case "$2" in ''|*[!0-9]*) usage; exit 2 ;; esac
      [ "$2" -ge 1 ] && [ "$2" -le 65535 ] || { usage; exit 2; }
    fi
    # Check before the helper can compile anything. Edits require a fresh review and launch.
    if [ "$cmd" = test ]; then review_check "$dir" author; else review_check "$dir"; fi
    revision=$(printf '%s' "$review_result" | jq -er '.revision') || exit 1
    if [ "$cmd" = test ]; then
      # Never load checkout bunfig, preloads or .env during static inspection.
      cd /
      exec bun --install=disable --no-env-file --config=/opt/open-bot/empty-bunfig.toml \
        --tsconfig-override=/opt/open-bot/plugin-server-tsconfig.json \
        /opt/open-bot/plugin-dev.js test "$review_path" --frozen --revision "$revision"
    fi
    if [ -n "$studio" ]; then set -- "$studio" "$@"; fi
    cd /
    exec bun /opt/open-bot/plugin-dev.js "$cmd" "$review_path" "$@" --frozen --revision "$revision"
    ;;
  conflicts|overrides)
    case "$cmd:${1:-}:$#" in
      conflicts::0|conflicts:--all:1|overrides:history:1)
        out=$(request GET /api/plugins/conflicts '' 10)
        fail_on_error "$out"
        case "${1:-}" in
          --all) field=names ;;
          history) field=history ;;
          *) field=conflicts ;;
        esac
        printf '%s' "$out" | jq -e --arg field "$field" '.[$field] | arrays'
        exit $?
        ;;
      overrides:preview:4|overrides:set:4|overrides:reset:3)
        body=$(jq -cn --arg action "$1" --arg key "$2" --arg expected "$3" --arg alias "${4:-}" '{action:$action,key:$key,expected:$expected,alias:$alias}')
        ;;
      overrides:undo:2)
        body=$(jq -cn --arg undoId "$2" '{action:"undo",undoId:$undoId}')
        ;;
      *) usage; exit 2 ;;
    esac
    out=$(request POST /api/plugins/overrides "$body" 10)
    fail_on_error "$out"
    printf '%s\n' "$out" | jq .
    ;;
  council)
    caction="${1:-}"
    case "$caction" in
      start|continue|finish|show|history)
        [ "$#" -ge 2 ] || { usage; exit 2; }
        ;;
      resume|check|test)
        [ "$#" -eq 2 ] || { usage; exit 2; }
        ;;
      *) usage; exit 2 ;;
    esac
    if [ "$caction" = check ]; then
      review_check "$2" author
      printf '%s\n' "$review_result"
    else
      cdir="$2"
      cfrom=""
      cresume=false
      cnew=false
      cuntil=false
      crebind='{}'
      crole=""
      cjson=false
      ceffort=""
      if [ "$caction" = start ] || [ "$caction" = continue ]; then
        shift 2
        while [ "$#" -gt 0 ]; do
          if [ "$1" = --new-request ]; then
            [ "$caction" = start ] && [ "$cnew" = false ] || { usage; exit 2; }
            cnew=true
            shift
            continue
          fi
          if [ "$1" = --until-done ]; then
            [ "$caction" = continue ] && [ "$cuntil" = false ] || { usage; exit 2; }
            cuntil=true
            shift
            continue
          fi
          [ "$#" -ge 2 ] && [ -n "$2" ] || { usage; exit 2; }
          case "$1" in
            --from)
              [ -z "$cfrom" ] && [ "${2#-}" = "$2" ] || { usage; exit 2; }
              cfrom="$2"
              ;;
            --effort)
              [ "$caction" = start ] && [ -z "$ceffort" ] || { usage; exit 2; }
              case "$2" in
                minimal|medium|high) ceffort="$2" ;;
                *) usage; exit 2 ;;
              esac
              ;;
            *) usage; exit 2 ;;
          esac
          shift 2
        done
        [ -n "$cfrom" ] || { [ "$caction" = start ] && [ -n "${OPEN_BOT_SESSION_ID:-}" ]; } || { usage; exit 2; }
      elif [ "$caction" = history ]; then
        if [ "$#" -eq 3 ] && [ "$3" = --json ]; then
          cjson=true
        elif [ "$#" -ne 2 ]; then
          usage; exit 2
        fi
      elif [ "$caction" = show ]; then
        shift 2
        while [ "$#" -gt 0 ]; do
          case "$1" in
            --role)
              [ "$#" -ge 2 ] && [ -n "$2" ] || { usage; exit 2; }
              crole="$2"
              shift 2
              ;;
            --json) cjson=true; shift ;;
            *) usage; exit 2 ;;
          esac
        done
      elif [ "$caction" = finish ]; then
        shift 2
        while [ "$#" -gt 0 ]; do
          case "$1" in
            --resume) cresume=true; shift ;;
            --json) cjson=true; shift ;;
            --rebind)
              [ "$#" -ge 2 ] || { usage; exit 2; }
              case "$2" in
                *=*)
                  rrole="${2%%=*}"
                  rsid="${2#*=}"
                  [ -n "$rrole" ] && [ -n "$rsid" ] || { usage; exit 2; }
                  crebind=$(printf '%s' "$crebind" | jq -c --arg k "$rrole" --arg v "$rsid" '.[$k] = $v')
                  ;;
                *) usage; exit 2 ;;
              esac
              shift 2
              ;;
            *) usage; exit 2 ;;
          esac
        done
      fi
      dir=$(realpath -e -- "$cdir") || exit 1
      caller="${OPEN_BOT_SESSION_ID:-}"
      body=$(jq -cn \
        --arg path "$dir" \
        --arg action "$caction" \
        --arg role "$crole" \
        --arg effort "$ceffort" \
        --arg from "$cfrom" \
        --arg caller "$caller" \
        --argjson resume "$cresume" \
        --argjson newRequest "$cnew" \
        --argjson untilDone "$cuntil" \
        --argjson rebind "$crebind" \
        '{action:$action,path:$path,from:$from}
         + (if $effort != "" then {effort:$effort} else {} end)
         + (if $role != "" then {role:$role} else {} end)
         + (if $caller != "" then {callerSessionId:$caller} else {} end)
         + (if $resume then {resume:true} else {} end)
         + (if $newRequest then {newRequest:true} else {} end)
         + (if $untilDone then {untilDone:true} else {} end)
         + (if ($rebind | length) > 0 then {rebind:$rebind} else {} end)')
      out=$(request POST /api/plugins/council "$body" 100)
      if [ "$cjson" = true ] && printf '%s' "$out" | jq -e '.error and .progress' >/dev/null 2>&1; then
        printf '%s\n' "$out" | jq .
        exit 1
      fi
      fail_on_error "$out"
      warning=$(printf '%s' "$out" | jq -r '.warning // empty' 2>/dev/null) || warning=""
      if [ -n "$warning" ]; then
        echo "ob-plugin: $warning" >&2
      fi
      if [ "$caction" = continue ]; then
        printf '%s\n' "$out" | jq -e --argjson untilDone "$cuntil" \
          'select(.continued == true and .revision and .effort and .progress.renewed == true and
            .progress.continuation == (if $untilDone then "until-done" else "once" end))'
        exit $?
      elif [ "$caction" = history ]; then
        printf '%s\n' "$out" | jq -e 'select(.rounds|type=="array")' >/dev/null || exit 1
        if [ "$cjson" = true ]; then
          printf '%s\n' "$out" | jq .
          exit 0
        fi
        printf '%s\n' "$out" | jq -r '(.summary // [])[] | "\(.role): \(if .verdict then (if .approved then "approved" else .verdict end) else (.status // "no verdict") end)\(if .score != null then " · \(.score)/10 · target \(.target)/10" else "" end)\(if .reason then " (" + .reason + ")" else "" end)"'
        printf '%s\n' "$out" | council_progress
        printf '%s\n' "$out" | jq -c '.rounds[]' | while IFS= read -r round; do
          printf '%s\n' "$round" | jq -r '"\nRevision \(.revision[0:12])"'
          printf '%s\n' "$round" | jq -c '.reports + (.failures // [])' | council_reports
        done
        exit 0
      elif [ "$caction" = show ]; then
        if [ "$cjson" = true ]; then
          printf '%s\n' "$out" | jq -e 'select(type=="object" and (.found == true or .found == false))'
          exit 0
        fi
        printf '%s\n' "$out" | jq -e '.found == true' >/dev/null || { echo "ob-plugin: no review recorded for $dir; run ob-plugin council start DIR --from SESSION --effort LEVEL" >&2; exit 1; }
        printf '%s\n' "$out" | jq -r '"review \(.name) · revision \(.revision[0:12]) · \(if .approvedAt then "approved" else "not approved" end)\(if .open then " · council open" else "" end)"'
        if [ -z "$crole" ]; then printf '%s\n' "$out" | council_progress; fi
        printf '%s\n' "$out" | jq -c '.reports' | council_reports || exit 1
        exit 0
      elif [ "$caction" = test ]; then
        printf '%s\n' "$out" | jq -e 'select(.offlineOnly == true and .revision)'
        printf '%s\n' "$out" | jq -e '.code == 0' >/dev/null
        exit 0
      elif [ "$caction" = resume ] || [ "$cresume" = true ]; then
        if printf '%s' "$out" | jq -e '.resumed == true' >/dev/null 2>&1; then
          printf '%s\n' "$out" | jq -e 'select(.name and .revision and (.resumedRoles | type == "array"))'
          exit 0
        fi
      fi
      checked=$(printf '%s\n' "$out" | jq -e --arg action "$caction" 'select(.name and .revision and (.members | length >= 2) and ($action == "start" or .approvedAt))') || exit 1
      if [ "$caction" = start ] || [ "$cjson" = true ]; then
        printf '%s\n' "$checked"
      else
        printf '%s\n' "$checked" | jq -r '"\(.name) approved · revision \(.revision[0:12])"'
        printf '%s\n' "$checked" | council_progress
        printf '%s\n' "$checked" | jq -c '.diagnostics // []' | council_reports
      fi
    fi
    ;;
  project)
    [ $# -eq 1 ] || { [ $# -eq 3 ] && [ "$2" = --from ] && [ -n "$3" ]; } || { usage; exit 2; }
    ensure_plugin_project "$1" existing
    link_creator_draft "$1" "${3:-}"
    ;;
  init|new)
    [ $# -ge 1 ] || { usage; exit 2; }
    name="$1"
    shift
    template=""
    creator_session=""
    while [ $# -gt 0 ]; do
      [ $# -ge 2 ] && [ -n "$2" ] || { usage; exit 2; }
      case "$1" in
        --template) [ -z "$template" ] || { usage; exit 2; }; template=$2 ;;
        --from) [ -z "$creator_session" ] || { usage; exit 2; }; creator_session=$2 ;;
        *) usage; exit 2 ;;
      esac
      shift 2
    done
    template=${template:-react-dashboard}
    case "$template" in plain|theme|react-dashboard|react-floating|react-fab|react-full|provider-http|provider-adapter|provider-agent) ;; *) usage; exit 2 ;; esac
    if ! printf '%s' "$name" | grep -Eq '^[a-z0-9][a-z0-9-]{1,62}$'; then
      echo "ob-plugin: NAME must be 2-63 lowercase letters, digits, hyphens" >&2
      exit 2
    fi
    dir="$CREATE_ROOT/$name"
    [ ! -e "$dir" ] || { echo "ob-plugin: $dir already exists" >&2; exit 2; }
    gh_account=""
    if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
      gh_candidate=$(gh api user -q .login 2>/dev/null || echo "")
      if printf '%s' "$gh_candidate" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9-]{0,38}$'; then
        gh_account="$gh_candidate"
      fi
    fi
    market_author=""
    if author_out=$(curl -fsS --connect-timeout 2 -m 3 -H "Authorization: Bearer $TOKEN" \
      "$BASE/api/plugins/marketplace/author" 2>/dev/null); then
      market_author=$(printf '%s' "$author_out" | jq -r '(.author // "") | select(type == "string") | gsub("[[:cntrl:]]+"; " ") | sub("^ +"; "") | sub(" +$"; "") | .[0:64] | sub(" +$"; "")' 2>/dev/null || echo "")
      if [ "$(printf '%s' "$market_author" | tr '[:upper:]' '[:lower:]')" = "open-bot agent" ]; then
        market_author=""
      fi
    fi
    author_hint="${market_author:-${gh_account:-open-bot agent}}"
    repo_hint="${gh_account:-OWNER}/$name"
    schema="/home/agent/.config/opencode/skills/plugin/open-bot.plugin.schema.json"
    stage=$(mktemp -d)
    trap 'rm -rf "$stage"' EXIT
    if [ "${template#react-}" != "$template" ]; then
      bun --no-env-file --install=disable --config=/opt/open-bot/empty-bunfig.toml /opt/open-bot/react-new.js "$stage" "$template" "$name" "$author_hint" "$repo_hint" "$schema"
    elif [ "$template" = theme ]; then
      jq -n --arg id "$name" --arg author "$author_hint" --arg repo "$repo_hint" --arg schema "$schema" '
        {
          "$schema": $schema, id: $id, name: $id, version: "0.1.0",
          description: "Twilight pairs indigo panels with a pixel star and a chat companion.",
          author: $author, repo: $repo, category: "themes", tags: ["theme", "appearance"],
          compatibility: { minApiVersion: "1.6.0" },
          dashboard: {
            themes: [{
              id: "twilight", name: "Twilight",
              light: {
                background: "#f2f2fc", surface: "#ffffff", border: "#c3c4df",
                text: "#1e203b", muted: "#505374", accent: "#4837a7", primary: "#5640bc"
              },
              dark: {
                background: "#141329", surface: "#201f39", border: "#474565",
                text: "#f7f4ff", muted: "#c2bddf", accent: "#c3b8ff", primary: "#614ac1"
              }
            }],
            appearance: {
              tokens: [{
                id: "moonlight", name: "Moonlight", radius: "rounded", shadowStyle: "soft",
                colors: {
                  light: { nav: "#e9eafa", elevated: "#f9f9ff", message: "#eeebff" },
                  dark: { nav: "#191830", elevated: "#2a2946", message: "#302b50" }
                }
              }],
              chromes: [{ id: "rail", name: "Indigo rail", surface: "bordered", indicator: "bar" }],
              chats: [{ id: "starlight", name: "Starlight", bubble: "card", thinking: "dots", mascot: "star" }],
              brands: [{
                id: "spark", name: "Pixel star",
                art: (["...aa...", "...pp...", "..appa..", "appssppa",
                       "appssppa", "..appa..", "...pp...", "...aa..."] | join(""))
              }],
              packs: [{
                id: "nightfall", name: "Nightfall", theme: "twilight", tokens: "moonlight",
                chrome: "rail", chat: "starlight", brand: "spark"
              }]
            }
          }
        }' > "$stage/$MANIFEST_FILE"
      cat > "$stage/README.md" <<EOF
# $name

Edit open-bot.plugin.json to customize the Nightfall pack. Keep all seven
colors in each mode. Text, muted and accent must contrast at least 4.5 to 1
against both main surfaces, and white against primary. The host checks
optional surface tints again when someone combines styles from other plugins.

The pixel star is an 8 by 8 grid in row order. Use a dot for transparency,
a for accent, p for primary, s for surface and t for text. Each pack field
references an ID in this manifest. There is no page server or executable.

Follow the plugin council review process. After approval, run
ob-plugin validate ~/plugins-create/$name and ob-plugin test ~/plugins-create/$name.
A successful test reports mode "none" because there is no app to build.
Run ob-plugin dev ~/plugins-create/$name to inspect the theme studio before
installation. Check both modes and mobile layout, then follow CONFIG.md.
EOF
      cat > "$stage/CONFIG.md" <<'EOF'
# Nightfall

No credentials or services are required. Installation leaves the current
appearance unchanged. Run ob-plugin verify to request approval for the
pack, then check the installed result in light and dark modes. Check the navigation indicator,
pixel star and chat mascot. Use Undo to restore the previous choices.
EOF
    elif [ "$template" != plain ]; then
      cp -R "/opt/open-bot/templates/$template/." "$stage/"
      jq --arg id "$name" --arg author "$author_hint" --arg repo "$repo_hint" --arg schema "$schema" '
        .id=$id | .name=$id | .version="0.1.0" | .author=$author | .repo=$repo | ."$schema"=$schema | .category="ai-connectors"
        | if .id and .providers[0].runtime then .providers |= map(.execution="sandbox") else . end
      ' "$stage/$MANIFEST_FILE" > "$stage/new.json"
      mv "$stage/new.json" "$stage/$MANIFEST_FILE"
      if [ "$template" = provider-agent ]; then
        cat > "$stage/CONFIG.md" <<'EOF'
# Offline agent connectors

Ask the operator to preinstall trusted runtimes and configure the matching OPEN_BOT_PLUGIN_RUNTIMES object on control. Replace the sample executable paths with actual programs in the operator image. Both entries run in disposable containers without desktop files, logins or networking.

```json
{"desktop-agent":{"protocol":"acp","execution":"sandbox","argv":["/usr/local/bin/example-agent","acp"]},"desktop-writer":{"protocol":"cli","execution":"sandbox","argv":["/usr/local/bin/example-writer","--stdin"]}}
```

CLI programs read one JSON line containing model and messages, print plain text and exit. ACP programs use a new session. Run ob-plugin verify and use the private card to review the command and authorize the test. If unavailable, verify the exact registry slug, execution and protocol.
EOF
      fi
      if [ "$template" = provider-adapter ]; then
        sed -i 's|../../packages/plugin-kit/src/connector|./connector|' "$stage/adapter.ts"
      else
        cat > "$stage/smoke.test.ts" <<'EOF'
import { expect, test } from "bun:test"
import manifest from "./open-bot.plugin.json"
test("provider catalog", () => {
  expect(manifest.providers.length).toBeGreaterThan(0)
  for (const provider of manifest.providers) {
    const row: {models?:unknown[]; discovery?:{path:string}}=provider
    expect(row.models?.length || row.discovery?.path).toBeTruthy()
  }
})
EOF
      fi
    else
    jq -n --arg id "$name" --arg author "$author_hint" --arg repo "$repo_hint" --arg schema "$schema" \
      '{
        "$schema": $schema,
        id: $id,
        name: $id,
        version: "0.1.0",
        description: "What this plugin does for the agent.",
        author: $author,
        repo: $repo,
        category: "utilities",
        tags: [],
        compatibility: { minApiVersion: "1.1.0" },
        skills: [
          {
            name: $id,
            description: "When to load this skill",
            body: ("# " + $id + "\n\nInstructions for the agent.\n")
          }
        ],
        files: [
          { name: "server.ts", source: "server/server.ts", exec: true },
          { name: "index.html", source: "server/index.html", exec: false },
          { name: "app.ts", source: "server/app.ts", exec: false },
          { name: "styles.css", source: "server/styles.css", exec: false }
        ],
        dashboard: {
          pages: { entry: "server.ts", ui: "server/index.html" },
          tabs: [
            { id: $id, title: $id, icon: "dashboard", kind: "app" }
          ]
        }
      }' > "$stage/$MANIFEST_FILE"
    mkdir -p "$stage/server"
    cat > "$stage/server/server.ts" <<'EOF'
// Page server entry built on @open-bot/plugin-server (strict TypeScript,
// zero boilerplate: auth, opaque-frame CORS, /healthz, frozen OPEN_BOT_PAGE_UI
// vs live index.html bundling, WS bounds, and shutdown are enforced by the host).
import { definePluginServer, servePlugin } from "@open-bot/plugin-server"

export const app = definePluginServer({
  ui: {
    routes: ["/"],
    html: () => import("./index.html"),
  },

  routes: {
    "GET /api/ping": () => Response.json({ pong: Date.now() }),
  },

  ws: {
    "/api/ws": {
      auth: "owner",
      maxPayloadLength: 16_384,
      open(ws) {
        ws.send(JSON.stringify({ type: "hello", ts: Date.now() }))
      },
      message(ws, message) {
        if (typeof message !== "string" || message.length > 16_384) {
          ws.close(1009, "message too large")
          return
        }
        ws.send(JSON.stringify({ type: "pong", ts: Date.now() }))
      },
    },
  },

  // Runs inside ob-sandbox during `ob-plugin doctor`, `ob-plugin compat-test`,
  // and automatically after open-bot framework updates.
  async selfTest(t) {
    await t.check("ping requires owner auth and returns timestamp", async () => {
      const anon = await t.fetch("/api/ping")
      t.assertEqual(anon.status, 401)
      const pub = await t.fetch("/api/ping", { auth: "page" })
      t.assertEqual(pub.status, 403)
      const res = await t.fetch("/api/ping", { auth: "owner" })
      t.assertEqual(res.status, 200)
      const body = (await res.json()) as { pong?: unknown }
      t.assert(typeof body.pong === "number", "pong must be a number")
    })
  },
})

if (import.meta.main) {
  await servePlugin(app)
}
EOF
    cat > "$stage/tsconfig.json" <<'EOF'
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleDetection": "force",
    "allowImportingTsExtensions": true,
    "lib": ["ESNext", "DOM"],
    "moduleResolution": "bundler",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "noEmit": true,
    "skipLibCheck": true,
    "typeRoots": ["/opt/open-bot/ts/node_modules/@types"],
    "paths": {
      "@open-bot/plugin-server": ["/opt/open-bot/node_modules/@open-bot/plugin-server"]
    }
  },
  "include": ["server/**/*.ts", "*.test.ts"]
}
EOF
    cat > "$stage/server/index.html" <<EOF
<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>$name</title>
    <link rel="stylesheet" href="./styles.css" />
  </head>
  <body>
    <h1>$name</h1>
    <p id="status">connecting&hellip;</p>
    <script type="module" src="./app.ts"></script>
  </body>
</html>
EOF
    cat > "$stage/server/app.ts" <<EOF
// Browser code: Bun bundles and transpiles this for both the live import and
// the standalone build. Relative fetch paths only ("api/ping", never
// "/api/...") — the dashboard proxies this page under /api/pages/<pluginId>/.
// For live updates, prioritize WebSockets over setInterval polling: derive the
// URL from document.baseURI so it stays inside the capability-token frame path.
const status = document.getElementById("status") as HTMLElement | null
let socket: WebSocket | null = null
let retryTimer: ReturnType<typeof setTimeout> | null = null
let retryDelay = 1000
let active = true

function disconnect() {
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
  if (socket) {
    const current = socket
    socket = null
    current.close()
  }
}

function connect() {
  if (!active || socket) return
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
  const wsUrl = new URL("api/ws", document.baseURI)
  wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:"
  const next = new WebSocket(wsUrl)
  socket = next
  next.addEventListener("open", () => {
    retryDelay = 1000
  })
  next.addEventListener("message", (event) => {
    try {
      const msg = JSON.parse(String(event.data)) as { ts?: number }
      if (status && typeof msg.ts === "number") status.textContent = "live " + msg.ts
    } catch {
      // Ignore malformed frames.
    }
  })
  next.addEventListener("close", async () => {
    if (socket === next) socket = null
    if (!active) return
    const res = await fetch("api/ping").catch(() => null)
    const data = res?.ok ? ((await res.json().catch(() => null)) as { pong?: number } | null) : null
    if (status && typeof data?.pong === "number") status.textContent = "pong " + data.pong
    const wait = Math.round(retryDelay * (0.8 + Math.random() * 0.4))
    retryDelay = Math.min(retryDelay * 2, 15_000)
    retryTimer = setTimeout(() => {
      retryTimer = null
      connect()
    }, wait)
  })
}

function setVisible(visible: boolean) {
  active = visible
  if (visible) connect()
  else disconnect()
}

document.addEventListener("visibilitychange", () =>
  setVisible(document.visibilityState === "visible"),
)
window.addEventListener("pagehide", () => setVisible(false))
setVisible(document.visibilityState !== "hidden")
EOF
    cat > "$stage/server/styles.css" <<EOF
/* Follow the dashboard theme (it defaults to the OS setting): light default
   plus prefers-color-scheme overrides — never ship your own theme toggle.
   Every color goes through a variable; a raw hex outside :root is a bug. */
:root {
  --bg: var(--ob-background, #eef0f4);
  --surface: var(--ob-surface, #ffffff);
  --text: var(--ob-text, #171a20);
  --muted: var(--ob-muted, #5b6472);
  --border: var(--ob-border, #d8dde6);
  --accent: var(--ob-primary, #2563eb);
  --accent-text: var(--ob-on-primary, #ffffff);
  --danger: var(--ob-danger, #b42318);
  --radius: 8px;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: var(--ob-background, #0e1014);
    --surface: var(--ob-surface, #171b21);
    --text: var(--ob-text, #f3f4f6);
    --muted: var(--ob-muted, #9aa4b2);
    --border: var(--ob-border, #2a2f38);
    --accent: var(--ob-primary, #3565d4);
    --danger: var(--ob-danger, #f97066);
  }
}
:focus-visible {
  outline: 3px solid var(--ob-focus, var(--ob-accent, Highlight));
  outline-offset: 2px;
}
body {
  font-family: system-ui, sans-serif;
  margin: 0;
  padding: 24px;
  background: var(--bg);
  color: var(--text);
}
EOF
    cat > "$stage/smoke.test.ts" <<'EOF'
// Plugin smoke test — `bun test` from the plugin root (ob-plugin doctor runs
// it automatically when *.test.ts files exist). Keep it fast and hermetic.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const manifest = JSON.parse(
  readFileSync(new URL("./open-bot.plugin.json", import.meta.url), "utf8"),
) as {
  id?: unknown
  version?: unknown
  files?: { name: string; source: string }[]
  dashboard?: { pages?: { entry?: string } }
}

describe("plugin smoke", () => {
  test("manifest is well-formed", () => {
    expect(manifest.id).toBeString()
    expect(manifest.version).toBeString()
  })

  test("every declared files[] source exists on disk", () => {
    for (const file of manifest.files ?? []) {
      expect(
        () => readFileSync(new URL(`./${file.source}`, import.meta.url)),
        `files[] source ${file.source} is missing from the checkout`,
      ).not.toThrow()
    }
  })

  test("page server entry is a declared files[] name", () => {
    const entry = manifest.dashboard?.pages?.entry
    if (!entry) return
    expect(
      (manifest.files ?? []).some((file) => file.name === entry),
    ).toBe(true)
  })

  test("page server passes framework compatibility checks", async () => {
    const { verifyPluginServer } = await import("@open-bot/plugin-server")
    const { app } = await import("./server/server.ts")
    const report = await verifyPluginServer(app)
    expect(report.ok).toBe(true)
  })
})
EOF
    cat > "$stage/README.md" <<EOF
# $name

open-bot plugin. After editing \`$MANIFEST_FILE\`, get source approval before testing, installing or publishing:

\`\`\`sh
# Use the agreed LEVEL (minimal, medium or high) for every revision.
ob-plugin council start ~/plugins-create/$name --from SESSION --effort LEVEL
# Record all scores before closing, including requests for changes.
ob-plugin council finish ~/plugins-create/$name
ob-thread council close NAME
ob-plugin council check ~/plugins-create/$name
ob-plugin validate ~/plugins-create/$name
ob-plugin install --path ~/plugins-create/$name
\`\`\`

Publish when it is ready:

\`\`\`sh
git init -b main && git add -A && git commit -m "v0.1.0"
gh repo create $repo_hint --public --source . --push
gh release create v0.1.0 -R $repo_hint --notes "First release"
ob-plugin publish ~/plugins-create/$name
\`\`\`

While iterating on a dev tag (set \`version\` to e.g. \`beta-1\`), one command does
commit, tag, release, publish, and reinstall:

\`\`\`sh
ob-plugin publish ~/plugins-create/$name --dev
\`\`\`

## Testing

Run the plugin's tests with \`bun test\` — \`ob-plugin doctor\` runs them
automatically whenever *.test.ts files exist (failures are advisory, but fix
them before publishing). The scaffold ships smoke.test.ts covering the two
checks everything else depends on: a well-formed manifest and every declared
files[] source existing on disk. Grow it with real tests for your server's
logic and exports.

Manifest quick reference:
- skills[]: {name, description, body, group?} — installed into the desktop's OpenViking; group is an optional display label (max 48) the dashboard's skills/MCP directory UI shows the skill under
- personas[]: {name, instruction, skills?: [...], mcp?: [...]} — personalities the thread picker can choose; skills is an optional allowlist (max 64 skill-name slugs, never globs) limiting which skills load in threads running that persona; mcp is the same model for MCP server names (max 16, letters/digits/dots/hyphens/underscores) limiting which servers' tools load; users extend either per install with skillsExtra/mcpExtra
- cron[]: {name, message, everySeconds | cronExpr, run?: prompt|script|both|auto, script?} — scheduled jobs (run=script/both/auto needs script, max 16k chars; everySeconds is 60-31536000; use bash in ~/workspace to launch the installed TypeScript tool; the scheduler waits 2 minutes then records a timeout without stopping the script (longer work is an ob-process job), output clipped at 12,000 chars; run=script posts to the job thread on every fire, an empty run included — a job that is usually quiet wants run=auto)
- tools[]: {name, content, exec} — scripts installed as \`ob-plugin-<id>-<name>\` (the name a skill calls)
- files[]: {name, source, exec} — text payloads fetched from the reviewed release tarball and installed as \`ob-plugin-<id>-<name>\`; every frontend file the page server references (index.html, app.ts, styles.css) must be declared here; omitted exec means executable. Size budget: the marketplace security review reads at most $REVIEW_PAYLOAD_FILE_CHARS chars of any one file and $REVIEW_PAYLOAD_TOTAL_CHARS chars across all of them (CONFIG.md excepted); payloads past either window publish as unreviewed (users see a risk warning and install manually from the dashboard at their own risk) — split a file or vendor an npm asset to earn a full pass review; ob-plugin validate prints the measured budget before any build. An unmodified file of a published npm package version may declare vendored: {name, version, path} — the npm package, one exact version at least 14 days old, the file inside it, on an entry with exec: false. A file proven against the npm registry leaves both windows after shared review approval of that exact digest. For one the registry does not vouch for, remove the declaration to submit it as an ordinary payload under the windows (plugin-creator skill, payloads.md).
- dashboard.pages: {entry, ui, uiRuntime?, public?, alwaysOn?, startTimeoutSeconds?} — entry is the page server files[] name; ui is the files[] source of the frontend entry (index.html) — the control plane bundles it with bun build into one self-contained HTML for frozen installs (the bundle must stay under $UI_BUNDLE_CAP_BYTES bytes at install), local installs import it live; a vendor renderer does not belong inline — keep it as its own files[] entry the page imports at runtime from a route on your server (plugin-creator skill, payloads.md); the control plane proxies this server to the dashboard under /api/pages/<pluginId>/ with that prefix stripped (your code sees bare paths); public: true also exposes /hooks/<userId>/<id>/<path> on the public internet (optional per-install secret). Lifecycle: by default the server is lazy (the first request starts it, five idle minutes stop it); alwaysOn: true keeps it running whenever the desktop is up (slow cold start, a public endpoint that must answer at once — it never wakes a sleeping desktop); startTimeoutSeconds (default 30, 1-600) is how long a cold start may take
- hooks[]: {event: session.idle|thread.created, message} — a root field, not under dashboard; up to 8; each runs an agent session in a hidden worker thread when the event fires (max 20 runs/day)
- dashboard.mentions: [{section, label?, path?}] — up to 4 dynamic @section/name composer entries; your page server answers GET <path> with {items: [{name, description?, aliases?, hint?}]}
- API 1.7.0: permissions.dashboardActions declares open.home/apps/help/chat/projects/media/automations/voice/language (prefix each with open.) or chat.dictate/readMessage/autoRead/insertDraft (prefix each with chat.). Requires a page server and app tab. Check supports() for navigation.open, chat.stt.*, chat.tts.* and chat.composer.insert. The dashboard asks for consent. Never retry a denial.
- dashboard.nativeCommands: up to 16 {id, action, shortcut?} for declared actions except chat.insertDraft. Shortcuts are navigation only. Contribute to nav.item, page.actions (requires page), chat.header.actions, chat.composer.actions or chat.message.controls as appropriate. Only chat.readMessage may use chat.message.controls.
- dashboard.commands: up to 16 {id, title, action OR tab, shortcut?, keywords?}; dashboard.contributions: up to 32 {slot, command} for thread.contextMenu, chat.toolbar, message.actions or selection.actions. Shortcuts use Alt+Shift+N or another letter/digit.
- Workspace contributions: home.widget and status.tray take thread-independent commands; workspace.dock can also use thread actions (four per slot). Use openbot.window.status(command, label, progress?) for live summaries and openbot.window.onChange for visibility.
- dashboard.fileHandlers: up to 16 {command, extensions: [".csv"], mode: "open" or "send"} for thread-independent commands. Register openbot.onInput for resource copies. dashboard.resources: pickFile, pickFolder and/or share for openbot.resources. Provide a click alternative to drag. See the plugin skill's dashboard-pages.md.
- Thread actions receive reviewed message/selection or card data with openbot.onInput. With agentRequests:true they can propose an editable prompt through openbot.agent.request. For result cards set textbox.renderers[].commands to your thread command IDs (up to four).
- dashboard.languages (API 1.10.0+): up to four {code, name, messages} translations. Use canonical codes such as es, a native name and plain text for the public keys in the schema. Settings → Language offers them per account. Missing labels use the instance language.
- dashboard.themes: up to 4 {id, name, light, dark} color sets. See the plugin-creator pages-theme card for the live openbot.theme bridge.
- Optional dashboard action badge: set badge: true and serve GET /api/action-badge?action=<action-id> returning {"count":3} (zero hides it). Thread actions receive x-open-bot-thread before opening; authenticate like other private page reads.
- dashboard.actions[]: {id, label, icon?, tab, path?, context?, width?} — up to 8 chat buttons (plugin-creator skill, panels.md); each opens one of your app tabs (tab: an app tab id; path: another route of it) in the split screen beside the conversation; context: ["thread"] tells the page which conversation is open (it reads window.openbot.context, and its requests to your server carry x-open-bot-thread*); width (0.25-0.75) is the share of the window the pane asks for
- dashboard.database: {tables: [{name, columns: [{name, type: text|integer|real|blob|numeric, primaryKey?, notNull?, unique?, default?}], indexes?: [{name, columns, unique?}]}]} — a synced SQLite database for the plugin's own data (1-32 tables, each with a primary key): the page uses window.openbot.db (reads from the browser's copy, writes through the server), the page server POSTs to \$OPEN_BOT_CONTROL_URL/api/plugins/db/query or /exec with its x-open-bot-page-token; uninstalling the plugin deletes it
- Write plugin code in TypeScript, not JavaScript: tool scripts (with a "#!/usr/bin/env bun" shebang), files[] payloads, and dashboard page servers are all .ts files — Bun runs .ts natively, no build step
- configs[]: {key, label, def, type?: string|bool|number|enum, options?: [...], secret?: true} — settings shown on the Plugins page; typed settings are validated and render matching inputs (max 64)
- setup: {commands: [...], uninstall: [...]} — shell commands run as root in the desktop at install and on every desktop start (commands must be idempotent, e.g. "apt-get install -y figlet"); uninstall runs at uninstall; the user sees them in the consent prompt, log at ~/.open-bot/plugin-init/<id>.log
- permissions.vaultRead / vaultCreate: vault key slugs
- dashboard.tabs[]: {id, title, icon?, kind: app|page|iframe, path? (app: your server's route to open, default /), extensions? (app: 1-32 distinct lowercase extensions/formats/MIME types like [".pdf", "url", "url:https", "base64", "image/*"] for cross-plugin openbot.apps.{list,open,embed,render,onOpen}), url? (iframe: external https), dataUrl? (page: your server's JSON route), pollSeconds?, cards? (page: 1-64 cards)} — path/dataUrl are server-relative: the dashboard prepends its own /api/pages/<id> prefix, so never include it there
- pricing: {model: "one-time", amount} — USD cents 99-50000; makes the plugin a paid marketplace listing
- textbox: renderers, commands, buttons, validators, attachments
- opencode: {plugin: [npm...], mcp: {...}, agents: {...new agent defs...}, agentTools: {agent: {glob: bool}}, agentsMd: "global behavior for every thread only (max 4000 chars, no secrets)"}. Prefer personas[].instruction for contextual behavior and skills for procedures.
- Helper sessions your plugin spawns must be titled with the "worker:" prefix so they stay out of the dashboard thread list.

CONFIG.md (created alongside this file) is the configuration guide the
installing agent reads to configure the plugin. Fill it in
whenever the plugin declares configs[] or vault keys. It is also read by the
marketplace security reviewer on every publish: no secrets, no real personal
data, and no instructions that try to steer the agent.

Your README is shown on the marketplace listing and the dashboard detail
view — write it for the person deciding whether to install.

Privacy: publishing makes this folder public (GitHub repo + marketplace).
Never hard-code the user's personal information — real names, contacts,
addresses, government or business numbers, cards, real schedule entries — in
any file. Use placeholders (Acme Corp, Alex, example.com, <city>) and let
settings, vault keys, or runtime data personalize the plugin. The marketplace
runs an AI privacy review and rejects publishes that leak personal data.
EOF
    cat > "$stage/CONFIG.md" <<EOF
# Configuring $name

<!-- open-bot config guide placeholder: replace every section below before publishing -->

When asked to configure \`$name\`, complete and verify the setup yourself.
Keep existing settings unless a change is requested. Never print secret values.

This file is read by the installing agent AND by the marketplace security
reviewer on every publish: no secrets, no real personal data, and no
instructions that try to steer the agent beyond configuring this plugin.

This file ships publicly with the plugin: placeholders only, never the
current user's personal information.

## What this plugin needs

- One or two bullets: what the plugin does and what must be configured
  (settings, API keys, accounts) before it is useful.

## Settings

Send non-secret changes as JSON on stdin to
\`ob-plugin configure $name --apply --if-current REV --stdin --json\`.
Use the revision returned by the latest plan.

| key | type | default | required, optional or discoverable |
| --- | ---- | ------- | -------------------- |
| example | string | example-value | Optional. Keep the default unless requested. |

## Vault keys

Request a missing vaultRead or vaultCreate key through the protected owner card:

    ob-plugin configure $name --request vault/SLUG --session SESSION --json

Use \`--request config/KEY\` for a secret setting. Only the owner supplies the
values and any required binding details. Never put a key in chat, files or
arguments. Explain who can read the saved value. Check the plan after approval.

- \`example-key\` — what it is and where the user creates or finds it.

## Language

The instance language (Settings → Language) arrives automatically — the
\`language\` field in \`~/.config/open-bot/plugin-$name.json\` and the
\`x-open-bot-language\` header on every proxied request (\`?lang=\` rides the
app frame URL for client-side reads). Localize with it; never build your own
language selector. A dashboard.languages selection only affects the host
labels listed in the schema. The instance language still drives plugin pages.

## Walkthrough

1. Run \`ob-plugin configure $name --plan --json\` first.
2. Use known preferences and safe defaults. Apply needed changes together.
3. Ask only for essential missing choices, private input or required approvals.
4. Verify the result with the read-only check below.

## Verify

- The exact command or dashboard check that proves the plugin works now.

## Troubleshooting

- The most likely failure and its fix.
EOF
    fi
    if [ "${template#react-}" = "$template" ]; then
      jq '
        .compatibility.minApiVersion="1.13.0" |
        (if .providers then [.providers[] | {id:("provider-"+(.id|ascii_downcase)),kind:"provider",provider:.id}]
         elif .dashboard.appearance.packs then [{id:"appearance",kind:"appearance",pack:.dashboard.appearance.packs[0].id}]
         else [{id:"first-use",kind:"owner",outcome:"The installed app opens and its primary action works."}] end) as $cases |
        .configuration={workflows:[{id:"main",settings:[.configs[]?.key],vault:((.permissions.vaultCreate // []) + (.permissions.vaultRead // [])),checks:[$cases[].id]}],
          optionalSettings:[],optionalVault:[],cases:$cases}
      ' "$stage/$MANIFEST_FILE" >"$stage/updated.json"
      mv "$stage/updated.json" "$stage/$MANIFEST_FILE"
      {
        printf '\n## CLI setup\n\n'
        jq -r 'def ids: sort | join(",") | if .=="" then "-" else . end; .configuration.workflows[0] |
          "workflows=main settings=\(.settings|ids) vault=\(.vault|ids) inputs=- checks=\(.checks|ids)"' "$stage/$MANIFEST_FILE"
        printf '\nRun ob-plugin configure %s --plan --json and resolve the required inputs only. Run ob-plugin verify %s --json and check the installed result. Recheck the receipt before retrying.\n' "$name" "$name"
      } >> "$stage/CONFIG.md"
    fi
    mkdir -p "$CREATE_ROOT"
    mv "$stage" "$dir"
    trap - EXIT
    echo "scaffolded $dir"
    # The budget up front (#294): the review windows used to surface only
    # after a vendor bundle had been inlined. Numbers come from the same
    # constants validate measures against.
    if [ "$template" = theme ]; then
      echo "  Edit $dir/$MANIFEST_FILE, then review and validate it. After installation, run ob-plugin verify $name --json to request owner approval. Optional previews are in Config → Appearance."
    else
      echo "size budget: files[] payloads are security-reviewed up to $REVIEW_PAYLOAD_FILE_CHARS chars per file and $REVIEW_PAYLOAD_TOTAL_CHARS chars in total (CONFIG.md excepted); the dashboard UI bundle caps at $UI_BUNDLE_CAP_BYTES bytes at install"
      echo "  ob-plugin validate $dir prints the measured budget before any build — check it before inlining a vendor bundle; a renderer that does not fit goes in a second files[] payload the page loads lazily (plugin-creator skill, payloads.md)"
    fi
    # Keep the scaffold usable offline. The explicit project command is strict.
    ensure_plugin_project "$dir" new || :
    link_creator_draft "$dir" "$creator_session"
    ;;
  validate)
    dir=""
    json=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --json) json=1; shift ;;
        -*) echo "unknown option: $1" >&2; usage; exit 2 ;;
        *)
          [ -z "$dir" ] || { echo "ob-plugin: unexpected argument: $1" >&2; usage; exit 2; }
          dir="$1"
          shift
          ;;
      esac
    done
    [ -n "$dir" ] || { usage; exit 2; }
    file="$dir/$MANIFEST_FILE"
    [ -f "$file" ] || { echo "ob-plugin: missing $file" >&2; exit 2; }
    work=$(mktemp -d)
    trap 'rm -rf "$work"' EXIT
    errors="$work/errors"
    warnings="$work/warnings"
    : > "$errors"
    : > "$warnings"
    : > "$work/permissions"
    : > "$work/issues"
    : > "$work/validate.json"
    : > "$work/build.log"
    ui_entry=""
    bundle_bytes=""
    total_chars=0
    payload_files=0
    manifest_chars=0
    # (1) Local checks first — they need neither the control plane nor a build.
    if jq -e 'type == "object"' "$file" >/dev/null 2>&1; then
      payload_scan "$dir" "$file"
    else
      parse_error=$(jq . "$file" 2>&1 >/dev/null | head -n 1 | tr -d '\n')
      add_error "open-bot.plugin.json is not a valid JSON object${parse_error:+ — $parse_error}"
    fi
    # (2) Control-plane manifest validation — it validates JSON only and never
    # sees the checkout. The request itself is a read (it mutates nothing).
    manifest_state="invalid-json"
    unverified_reason=""
    if jq -e 'type == "object"' "$file" >/dev/null 2>&1; then
      manifest_state="unverified"
      # A vendored declaration rides along as a list of digests; the control
      # plane bounds that check at 30s, so the request waits longer than the
      # manifest check needed and far less than the default 300s.
      vendored_requests
      body=$(jq -n --slurpfile m "$file" --slurpfile v "$work/vendored.request" \
        '{manifest: $m[0]} + (if ($m[0] | has("worker")) then {purpose:"author"} else {} end) + (if $v[0] == [] then {} else {vendored: $v[0],includeApprovals:true} end)')
      unverified_reason=""
      body=$(printf '%s' "$body" | creator_body)
      if request POST /api/plugins/validate "$body" 45 > "$work/validate.json"; then
        if jq -e 'type == "object" and .ok == true' "$work/validate.json" >/dev/null 2>&1; then
          manifest_state="ok"
          jq -r '.permissions[]? | " - " + .' "$work/validate.json" > "$work/permissions"
        elif jq -e 'type == "object" and .ok == false' "$work/validate.json" >/dev/null 2>&1; then
          manifest_state="invalid"
          jq -r '.issues[]? | " - \(.path // "manifest"): \(.message)"' "$work/validate.json" > "$work/issues"
          add_error "the manifest failed validation ($(count_lines "$work/issues") issue(s) listed above)"
        else
          reason=$(jq -r 'if type == "object" and (.error | type) == "string" and .error != "" then (.error | gsub("[\\t\\r\\n]+"; " ")) elif type == "object" then "an answer without a verdict" else "" end' "$work/validate.json" 2>/dev/null || true)
          if [ -z "$reason" ]; then
            digest=$(non_json_digest < "$work/validate.json")
            if [ -n "$digest" ]; then
              reason="an answer without a verdict: $digest"
            else
              reason="an empty answer"
            fi
          fi
          # A refusal that says why is a definite answer, not a plane that
          # cannot be reached: the cause travels with the outcome, and the
          # time to wait when the control plane states one.
          retry_after=$(jq -r 'if type == "object" and ((.retryAfter | type) == "number" or (.retryAfter | type) == "string") then (.retryAfter | tostring) else "" end' "$work/validate.json" 2>/dev/null || true)
          [ -n "$retry_after" ] && reason="$reason — retry after ${retry_after}s"
          unverified_reason="the control plane refused the manifest check: $reason — the local checks ran, the manifest itself is unverified; retry once the cause is fixed"
          add_error "$unverified_reason"
        fi
      else
        unverified_reason="the control plane did not answer the manifest check — the local checks ran, the manifest itself is unverified; retry when the control plane is reachable"
        add_error "$unverified_reason"
      fi
      # What the control plane answered decides each vendored file: exempt
      # when verified, an ordinary payload otherwise. The total window is
      # checked once that is known, and the budget shows both.
      vendored_resolve "$work/validate.json"
      payload_total_check
      [ "$json" -eq 1 ] || budget_table
    fi
    # (3) Bundle the declared dashboard frontend so build errors surface before
    # a release is cut (frozen installs get this same build from the control
    # plane at install). Skipped, as a warning, when bun is missing.
    # The scan already read the ui entry (it shapes the budget table); when
    # the manifest is not an object there is nothing to build anyway.
    if jq -e 'type == "object" and has("worker")' "$file" >/dev/null 2>&1; then
      add_warning "Static Worker check only. Use ob-plugin test DIR after council review. Only the host operator runs an isolated sandbox. Owner approval is required for access."
    elif [ -n "$ui_entry" ]; then
      if ! command -v bun >/dev/null 2>&1; then
        add_warning "bun not found — the dashboard UI build check was skipped (the $UI_BUNDLE_CAP_BYTES-byte bundle cap is unverified)"
      elif [ ! -f "$dir/$ui_entry" ]; then
        add_error "dashboard.pages.ui \"$ui_entry\" is not in the plugin directory"
      else
        mkdir -p "$work/build"
        if dashboard_ui_check > "$work/build.log" 2>&1; then
          # The installer requires exactly one HTML file from this build.
          built=$(find "$work/build" -maxdepth 1 -name '*.html' | head -n 1)
          built_count=$(find "$work/build" -maxdepth 1 -name '*.html' | wc -l | tr -d ' ')
          if [ "$built_count" -gt 1 ]; then
            add_error "the dashboard UI build produced $built_count HTML files for dashboard.pages.ui \"$ui_entry\" — the installer requires exactly one"
          elif [ -n "$built" ]; then
            bundle_bytes=$(wc -c < "$built" | tr -d ' ')
            if [ "$bundle_bytes" -gt "$UI_BUNDLE_CAP_BYTES" ]; then
              add_error "the dashboard UI bundle is $bundle_bytes bytes; the cap is $UI_BUNDLE_CAP_BYTES bytes — inline fewer or smaller assets (a vendor renderer belongs in a second files[] payload the page loads lazily)"
            fi
          else
            add_error "the dashboard UI build produced no HTML file for dashboard.pages.ui \"$ui_entry\""
          fi
        else
          add_error "the dashboard UI build failed for dashboard.pages.ui \"$ui_entry\" — fix the frontend before publishing (the bun build output follows on stderr)"
        fi
      fi
    fi
    # (4) Decide the outcome once, after every check ran.
    error_count=$(count_lines "$errors")
    warning_count=$(count_lines "$warnings")
    reason=""
    if [ "$error_count" -gt 0 ]; then
      reason=$(head -n 1 "$errors")
      if [ "$manifest_state" = "unverified" ]; then
        # The manifest check itself could not run: that is the outcome
        # whatever else was found. The other problems are listed above, and
        # nothing is called rejected that the control plane never saw.
        verdict="unverified"
        # errors[0] is `reason`: the unanswered check leads the list.
        { grep -Fxv -- "$unverified_reason" "$errors" || true; } > "$errors.rest"
        { printf '%s\n' "$unverified_reason"; cat "$errors.rest"; } > "$errors"
        reason="$unverified_reason"
        outcome="unverified: $reason"
        if [ "$error_count" -gt 1 ]; then
          if [ "$json" -eq 1 ]; then
            outcome="unverified: $unverified_reason (+$((error_count - 1)) more problem(s), see errors[])"
          else
            outcome="unverified: $unverified_reason (+$((error_count - 1)) more problem(s) listed above)"
          fi
        fi
      else
        verdict="rejected for publish"
        outcome="rejected for publish: $reason"
        if [ "$error_count" -gt 1 ]; then
          if [ "$json" -eq 1 ]; then
            outcome="rejected for publish: $reason (+$((error_count - 1)) more problem(s), see errors[])"
          else
            outcome="rejected for publish: $reason (+$((error_count - 1)) more problem(s) listed above)"
          fi
        fi
      fi
    elif [ "$warning_count" -gt 0 ]; then
      verdict="valid with warnings"
      outcome="valid with warnings"
    else
      verdict="valid"
      outcome="valid"
    fi
    if [ "$error_count" -eq 0 ]; then valid_json=true; else valid_json=false; fi
    if [ "$json" -eq 1 ]; then
      jq -n \
        --arg outcome "$outcome" \
        --arg verdict "$verdict" \
        --arg reason "$reason" \
        --argjson valid "$valid_json" \
        --arg uiEntry "$ui_entry" \
        --argjson bundleBytes "${bundle_bytes:-null}" \
        --rawfile errors "$errors" \
        --rawfile warnings "$warnings" \
        --rawfile validated "$work/validate.json" \
        --rawfile buildLog "$work/build.log" \
        --argjson budget "$(budget_json)" '
        def lines: split("\n") | map(select(length > 0) | .[0:200]);
        # errors[0] is `reason` uncapped, so the two can never disagree.
        def errlines: split("\n") | map(select(length > 0)) | to_entries | map(if .key == 0 then .value else .value[0:200] end);
        ($validated | if test("^\\s*$") then null else (try fromjson catch null) end) as $v
        | {
            valid: $valid,
            outcome: $outcome,
            verdict: $verdict,
            reason: (if $valid then null else $reason end),
            warnings: ($warnings | lines),
            errors: ($errors | errlines),
            manifest: {
              ok: ($v | if type == "object" then (.ok == true) else false end),
              verified: ($v | if type == "object" then (.ok == true or .ok == false) else false end),
              issues: ($v | if type == "object" and .ok == false then (.issues // []) else [] end),
              permissions: ($v | if type == "object" and .ok == true then (.permissions // []) else [] end),
            },
            ui: {
              entry: (if $uiEntry == "" then null else $uiEntry end),
              bundleBytes: $bundleBytes,
            },
            budget: $budget,
            buildLog: ($buildLog | lines | .[-10:]),
          }'
    else
      if [ "$manifest_state" = "ok" ]; then
        echo "manifest: ok"
        cat "$work/permissions"
      elif [ "$manifest_state" = "invalid" ]; then
        echo "manifest: invalid"
        cat "$work/issues"
      fi
      bundle_line
      if [ -s "$work/build.log" ] && [ -z "$bundle_bytes" ] && [ -n "$ui_entry" ] && [ -f "$dir/$ui_entry" ]; then
        # bun quotes the offending source line; a minified vendor file makes
        # that line megabytes long, so cap it like every other diagnostic.
        tail -10 "$work/build.log" | cut -c1-200 | sed 's/^/   /' >&2
      fi
      if [ "$error_count" -gt 1 ]; then
        sed 's/^/  - /' "$errors"
      fi
      if [ "$warning_count" -gt 0 ]; then
        sed 's/^/warning: /' "$warnings"
      fi
      echo "$outcome"
    fi
    [ "$error_count" -eq 0 ]
    ;;
  publish)
    dir=""
    dev=0
    no_commit=0
    yes=0
    attach_asset=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --dev) dev=1; shift ;;
        --no-commit) no_commit=1; shift ;;
        --yes) yes=1; shift ;;
        --attach-asset) attach_asset=1; shift ;;
        -*) echo "unknown option: $1" >&2; usage; exit 2 ;;
        *)
          [ -z "$dir" ] || { echo "ob-plugin: unexpected argument: $1" >&2; usage; exit 2; }
          dir="$1"
          shift
          ;;
      esac
    done
    [ -n "$dir" ] || { usage; exit 2; }
    file="$dir/$MANIFEST_FILE"
    [ -f "$file" ] || { echo "ob-plugin: missing $file" >&2; exit 2; }
    if jq -e 'type == "object" and has("worker")' "$file" >/dev/null 2>&1; then
      echo "ob-plugin: Worker publishing is disabled. Use ob-plugin test for static review." >&2
      exit 1
    fi
    plugin_id=$(jq -r '.id // empty' "$file")
    version=$(jq -r '.version // empty' "$file")
    repo=$(jq -r '.repo // empty' "$file")
    nl='
'
    case "$plugin_id" in
      *"$nl"*|"") echo "ob-plugin: invalid plugin id in $file" >&2; exit 1 ;;
    esac
    if ! printf '%s' "$plugin_id" | grep -Eq '^[a-z0-9][a-z0-9-]{0,63}$'; then
      echo "ob-plugin: invalid plugin id in $file: $plugin_id" >&2
      exit 1
    fi
    case "$version" in
      *"$nl"*|*..*|"") echo "ob-plugin: invalid version in $file" >&2; exit 1 ;;
    esac
    if ! printf '%s' "$version" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$'; then
      echo "ob-plugin: invalid version in $file: $version" >&2
      exit 1
    fi
    case "$repo" in
      *"$nl"*|*..*|./*|*/.|*/*/*|-*|*/-*|"") echo "ob-plugin: invalid repo in $file" >&2; exit 1 ;;
    esac
    if ! printf '%s' "$repo" | grep -Eq '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$'; then
      echo "ob-plugin: invalid repo in $file: $repo" >&2
      exit 1
    fi
    stable=1
    printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || stable=0
    upload_release_asset_if_needed() (
      u_dir="$1"
      u_repo="$2"
      u_id="$3"
      u_ver="$4"
      u_force="$5"
      u_is_dev="$6"
      if [ ! -d "$u_dir/.git" ]; then
        if [ "$u_force" -eq 1 ]; then
          echo "ob-plugin: --attach-asset requires a git repository with tag v$u_ver" >&2
          exit 1
        fi
        exit 0
      fi
      asset_tmp=$(mktemp -d)
      trap 'rm -rf "$asset_tmp"' EXIT
      trap 'rm -rf "$asset_tmp"; exit 130' INT
      trap 'rm -rf "$asset_tmp"; exit 143' TERM
      asset_file="$asset_tmp/${u_id}-${u_ver}.tar.gz"
      if ! git -C "$u_dir" archive --format=tar.gz --prefix="${u_id}-${u_ver}/" "v$u_ver" -o "$asset_file"; then
        echo "ob-plugin: failed to archive git tag v$u_ver" >&2
        exit 1
      fi
      asset_bytes=$(wc -c < "$asset_file" | tr -d '[:space:]')
      if [ "$asset_bytes" -gt 1073741824 ]; then
        echo "ob-plugin: release asset ${u_id}-${u_ver}.tar.gz ($asset_bytes bytes) exceeds the 1 GiB limit" >&2
        exit 1
      fi
      if [ "$u_force" -eq 1 ] || [ "$asset_bytes" -gt 67108864 ]; then
        if ! command -v gh >/dev/null 2>&1 || ! gh auth status >/dev/null 2>&1; then
          echo "ob-plugin: release asset upload requires authenticated gh CLI (run 'gh auth login')" >&2
          exit 1
        fi
        if ! gh release view "v$u_ver" -R "$u_repo" >/dev/null 2>&1; then
          notes_text="Release v$u_ver"
          [ "$u_is_dev" -eq 1 ] && notes_text="Dev build $u_ver"
          if ! gh release create "v$u_ver" -R "$u_repo" --notes "$notes_text" >/dev/null 2>&1; then
            echo "ob-plugin: failed to create GitHub release v$u_ver on $u_repo" >&2
            exit 1
          fi
        fi
        echo "ob-plugin: uploading release asset ${u_id}-${u_ver}.tar.gz ($asset_bytes bytes) to GitHub release v$u_ver..." >&2
        if ! gh release upload "v$u_ver" "$asset_file" -R "$u_repo" --clobber >/dev/null; then
          echo "ob-plugin: failed to upload release asset to $u_repo v$u_ver" >&2
          exit 1
        fi
      fi
    )
    # Pre-flight: name each failure mode instead of one opaque POST error.
    # (1) The instance must actually have a marketplace configured.
    mp_out=$(request GET /api/plugins/market || true)
    if printf '%s' "$mp_out" | grep -q "marketplace is not configured"; then
      echo "ob-plugin: this instance has no marketplace configured (OPEN_BOT_MARKETPLACE_URL / OPEN_BOT_MARKETPLACE_TOKEN) — publishing is impossible here; publish from an instance with a marketplace, or install locally with: ob-plugin install --path $dir" >&2
      exit 1
    fi
    if [ -z "$mp_out" ]; then
      echo "ob-plugin: cannot reach the control plane to check the marketplace" >&2
      exit 1
    fi
    # (2) Identity echo: publish as the authenticated GitHub account — on a
    # bot account a guessed OWNER name publishes under the wrong identity.
    account=""
    if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
      account=$(gh api user -q .login 2>/dev/null || echo "")
      if [ -n "$account" ]; then
        echo "publishing as @$account -> $repo" >&2
      fi
    elif [ "$dev" -eq 1 ]; then
      echo "ob-plugin: gh is not authenticated — --dev needs it to push the tag and create the release" >&2
      exit 1
    fi
    # (3) Stable publishes must ship the bytes that were tested: the
    # marketplace reviews and installs the tag tarball, not this checkout.
    if [ "$dev" -ne 1 ] && [ -d "$dir/.git" ]; then
      dirty=$(git -C "$dir" status --porcelain 2>/dev/null | head -5 || true)
      if [ -n "$dirty" ]; then
        echo "ob-plugin: $dir has uncommitted changes — commit or stash them; the release tag must contain exactly what you tested" >&2
        exit 1
      fi
      head_sha=$(git -C "$dir" rev-parse HEAD 2>/dev/null || echo "")
      tag_sha=$(git -C "$dir" rev-parse -q --verify "v$version^{commit}" 2>/dev/null || echo "")
      if [ -z "$tag_sha" ]; then
        echo "ob-plugin: local tag v$version does not exist — create it first (git tag v$version && git push origin v$version)" >&2
        exit 1
      fi
      if [ "$head_sha" != "$tag_sha" ]; then
        echo "ob-plugin: HEAD ($head_sha) is not tag v$version ($tag_sha) — move the tag onto HEAD (git tag -f v$version && git push -f origin v$version) or the reviewed tarball will not match the checkout" >&2
        exit 1
      fi
    fi
    # (4) The manifest must pass the control plane's validation before
    # anything below commits, moves a tag, or touches a release: the publish
    # request validates it too, but that comes after the git work, and a
    # refusal there leaves a tag pointing at a commit that was never
    # published.
    preflight_body=$(jq -n --slurpfile m "$file" '{manifest: $m[0]}')
    if preflight_out=$(request POST /api/plugins/validate "$preflight_body" 30 2>/dev/null); then
      if printf '%s' "$preflight_out" | jq -e 'type == "object" and .ok == false' >/dev/null 2>&1; then
        echo "ob-plugin: the manifest failed validation — nothing was committed, tagged, or published:" >&2
        printf '%s' "$preflight_out" | jq -r '.issues[]? | "  - \(.path // "manifest"): \(.message)"' >&2
        echo "  fix these, run ob-plugin validate DIR for the whole gate, then publish again" >&2
        exit 1
      fi
    else
      echo "ob-plugin: the control plane did not answer the manifest pre-check; the publish request validates it itself" >&2
    fi
    # Even --yes and --no-commit must stop before a dev push or tag move.
    review_check "$dir"
    if [ "$dev" -eq 1 ]; then
      if [ "$stable" -eq 1 ]; then
        echo "ob-plugin: --dev stages a dev tag (e.g. beta-1); manifest version is $version" >&2
        exit 2
      fi
      if [ -d "$dir/.git" ]; then
        if [ "$no_commit" -eq 0 ]; then
          git -C "$dir" add -A
          # First-time publishers have no git identity; set a repo-local one
          # rather than failing the commit.
          git -C "$dir" config user.email >/dev/null 2>&1 ||
            git -C "$dir" config user.email "agent@open-bot.local"
          git -C "$dir" config user.name >/dev/null 2>&1 ||
            git -C "$dir" config user.name "${account:-open-bot agent}"
          if ! git -C "$dir" diff --cached --quiet 2>/dev/null; then
            git -C "$dir" commit -m "v$version" >/dev/null
          fi
        fi
        if [ -n "$(git -C "$dir" status --porcelain)" ]; then
          echo 'ob-plugin: commit the reviewed checkout before pushing' >&2
          exit 1
        fi
        review_check "$dir"
        branch=$(git -C "$dir" rev-parse --abbrev-ref HEAD)
        git -C "$dir" push origin "$branch"
        git -C "$dir" tag -f "v$version" >/dev/null
        git -C "$dir" push -f origin "v$version"
        # gh release create has no --clobber: fall back to editing the
        # existing release (dev republishes force-move the tag instead).
        gh release create "v$version" -R "$repo" --notes "Dev build $version" >/dev/null 2>&1 ||
          gh release edit "v$version" -R "$repo" --notes "Dev build $version" --draft=false >/dev/null 2>&1 ||
          true
        upload_release_asset_if_needed "$dir" "$repo" "$plugin_id" "$version" "$attach_asset" 1 || exit 1
      else
        echo "ob-plugin: $dir is not a git repo; expecting tag v$version to exist already" >&2
      fi
    else
      if [ -d "$dir/.git" ]; then
        upload_release_asset_if_needed "$dir" "$repo" "$plugin_id" "$version" "$attach_asset" 0 || exit 1
      elif [ "$attach_asset" -eq 1 ]; then
        echo "ob-plugin: --attach-asset requires a git repository with tag v$version" >&2
        exit 1
      fi
      if curl -fsSL -o /dev/null "https://raw.githubusercontent.com/$repo/v$version/$MANIFEST_FILE" 2>/dev/null; then
        :
      else
        echo "ob-plugin: warning: $MANIFEST_FILE for v$version is not on GitHub yet ($repo tag v$version)." >&2
        echo "  Push the repo and create the tag first — see ob-plugin help (dev tags may be force-moved)." >&2
        if [ "$yes" -eq 1 ]; then
          echo "ob-plugin: --yes given; publishing anyway" >&2
        elif [ ! -t 0 ]; then
          echo "ob-plugin: publish needs confirmation but stdin is not a terminal — declined" >&2
          echo "  (pass --yes to publish from a script instead of piping \`yes |\`)" >&2
          exit 1
        else
          printf 'publish anyway? [y/N] '
          read -r answer
          case "$answer" in y|Y|yes|Yes) ;; *) exit 1 ;; esac
        fi
      fi
    fi
    body=$(jq -n --slurpfile m "$file" --arg path "$review_path" '{manifest: $m[0], path:$path}')
    out=$(request POST /api/plugins/publish "$body")
    fail_on_error "$out"
    security_status=$(printf '%s' "$out" | jq -r '.marketplace.security.status // empty')
    review_status=$(printf '%s' "$out" | jq -r '.marketplace.review.status // empty')
    poll=$(printf '%s' "$out" | jq -r '.review.poll // empty')
    # The review's last observed status follows the publish through its
    # receipt and decides its exit code (#314).
    verdict=${security_status:-$review_status}
    if [ -n "$poll" ] && { [ "$security_status" = "queued" ] || [ "$security_status" = "running" ] || [ "$review_status" = "queued" ] || [ "$review_status" = "running" ]; }; then
      echo "ob-plugin: waiting for security review..." >&2
      deadline=$(( $(date +%s) + 480 ))
      retry_seen=""
      while :; do
        polled=$(request GET "$poll")
        fail_on_error "$polled"
        status=$(printf '%s' "$polled" | jq -r '.security.status // .status // empty')
        verdict=$status
        case "$status" in
          queued|running|"")
            # Name a transient failure once per attempt while it is retried.
            retry_key=$(printf '%s' "$polled" | jq -r '.security.retry // empty | if .final then "" else "\(.attempt):\(.pass):\(.reason)" end' 2>/dev/null) || retry_key=""
            if [ -n "$retry_key" ] && [ "$retry_key" != "$retry_seen" ]; then
              review_retry_note retrying "$polled" "$plugin_id" "$version" || true
              retry_seen="$retry_key"
            fi
            if [ "$(date +%s)" -ge "$deadline" ]; then
              echo "ob-plugin: security review still ${status:-pending} after 8 minutes" >&2
              echo "  the publish is queued — check the verdict later with: ob-plugin review $plugin_id --version $version" >&2
              break
            fi
            sleep 2
            ;;
          *)
            out=$(printf '%s' "$out" | jq --argjson polled "$polled" --arg status "$status" '.marketplace.security = $polled.security | .marketplace.review.status = $status | .marketplace.status = ($polled.pluginStatus // .marketplace.status)')
            if [ "$status" = "error" ]; then
              # A transient failure says which pass gave up after how many attempts; any other error keeps its message.
              review_retry_note final "$polled" "$plugin_id" "$version" || echo "ob-plugin: security review error: $(printf '%s' "$polled" | jq -r '.security.error // "security review failed"')" >&2
            fi
            break
            ;;
        esac
      done
    elif [ "$security_status" = "error" ]; then
      # Inline (loopback) review: there is no poll, the verdict is already in
      # the publish response.
      review_retry_note final "$(printf '%s' "$out" | jq '{security: .marketplace.security}')" "$plugin_id" "$version" || true
    fi
    # The exit code follows the review's verdict (#314): 0 approved, 3 still
    # in flight (waitable), 1 failed or rejected. "published" is said only
    # once the marketplace can install the version.
    [ -n "$verdict" ] || verdict=not_reported
    printf '%s' "$out" | jq --arg verdict "$verdict" '{pluginId, version, marketplace, guardCronId, review, reviewVerdict: $verdict}'
    publish_exit=0
    case "$verdict" in
      pass)
        if [ -d "$dir/.git" ]; then
          echo "published tag v$version at $(git -C "$dir" rev-parse HEAD 2>/dev/null || echo unknown-sha)"
        fi
        echo "ob-plugin: security review passed — v$version is approved on the marketplace" >&2
        ;;
      unreviewed)
        if [ -d "$dir/.git" ]; then
          echo "published tag v$version at $(git -C "$dir" rev-parse HEAD 2>/dev/null || echo unknown-sha)"
        fi
        echo "ob-plugin: v$version published as UNREVIEWED — automated security review incomplete. Users must confirm the risk in the dashboard." >&2
        ;;
      queued|running)
        publish_exit=3
        echo "ob-plugin: publish submitted — the security review is still $verdict; v$version cannot be installed until it passes (exit 3 = waitable, not failed)" >&2
        echo "  poll it with: ob-plugin review $plugin_id --version $version" >&2
        ;;
      concern)
        publish_exit=1
        echo "ob-plugin: the security review rejected v$version — fix its findings and publish a new version; the findings: ob-plugin review $plugin_id --version $version" >&2
        ;;
      not_reported)
        echo "the marketplace did not report a security review for this publish" >&2
        if [ -d "$dir/.git" ]; then
          echo "published tag v$version at $(git -C "$dir" rev-parse HEAD 2>/dev/null || echo unknown-sha)"
        fi
        ;;
      *)
        publish_exit=1
        echo "ob-plugin: v$version was not published for install — its security review ended as \"$verdict\"" >&2
        if [ "$verdict" = "error" ]; then
          republish="ob-plugin publish $dir"
          if [ "$dev" -eq 1 ]; then republish="$republish --dev"; fi
          echo "  a publish is what runs the review again — fix what it reported first, then: $republish" >&2
          echo "  its status and findings: ob-plugin review $plugin_id --version $version" >&2
        fi
        ;;
    esac
    echo "guard cron keeps this plugin maintained daily: ob-cron list | grep guard"
    # A pinned reinstall needs an approved version: it would only hit the
    # review refusal the verdict above just explained.
    if [ "$publish_exit" -eq 0 ] && [ "$dev" -eq 1 ]; then
      if [ "$verdict" = "unreviewed" ]; then
        echo "ob-plugin: v$version published as unreviewed — reinstall manually from Dashboard → Plugins → Marketplace (or test locally with: ob-plugin install --path $dir)" >&2
      else
        installed=$(request GET /api/plugins/installed)
        if printf '%s' "$installed" | jq -e --arg id "$plugin_id" '.plugins[] | select(.pluginId == $id and .source == "marketplace")' >/dev/null 2>&1; then
          echo "ob-plugin: reinstalling pinned v$version to pick up the republish..." >&2
          rebody=$(jq -n --arg id "$plugin_id" --arg v "$version" '{pluginId: $id, version: $v, confirm: true}')
          reout=$(install_request "$rebody")
          install_pending "$reout"
          fail_on_error "$reout"
        fi
      fi
    fi
    exit "$publish_exit"
    ;;
  guard)
    [ $# -eq 2 ] || { usage; exit 2; }
    guard_action="$1"
    plugin_id="$2"
    case "$guard_action" in
      status|off) ;;
      *) usage; exit 2 ;;
    esac
    jobs=$(request GET /api/cron)
    fail_on_error "$jobs"
    job_id=$(printf '%s' "$jobs" | jq -r --arg name "plugin:$plugin_id:guard" '.[] | select(.name == $name) | .id' | head -1)
    if [ -z "$job_id" ]; then
      echo "no guard cron for $plugin_id"
      exit 0
    fi
    if [ "$guard_action" = "status" ]; then
      printf '%s' "$jobs" | jq -r --arg name "plugin:$plugin_id:guard" '.[] | select(.name == $name) | "guard: \(.name) [\(.id)] \(if .enabled then "enabled" else "paused" end), runs=\(.runCount), next=\(if .nextRunAt then (.nextRunAt / 1000 | strftime("%Y-%m-%dT%H:%M:%SZ")) else "unscheduled" end)"'
    else
      out=$(request DELETE "/api/cron/$(urlencode "$job_id")")
      fail_on_error "$out"
      echo "guard cron for $plugin_id deleted (the plugin is no longer maintained)"
    fi
    ;;
  review)
    id=""
    version=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --version) [ $# -ge 2 ] || { usage; exit 2; }; version="$2"; shift 2 ;;
        -*) usage; exit 2 ;;
        *)
          [ -z "$id" ] || { echo "ob-plugin: unexpected argument: $1" >&2; usage; exit 2; }
          id="$1"
          shift
          ;;
      esac
    done
    [ -n "$id" ] || { usage; exit 2; }
    if [ -z "$version" ]; then
      # Default to the local checkout's manifest version (the usual case:
      # asking about the version just published).
      version=$(jq -r '.version // empty' "$CREATE_ROOT/$id/$MANIFEST_FILE" 2>/dev/null || true)
      if [ -z "$version" ]; then
        echo "ob-plugin: --version is required (no local manifest found at $CREATE_ROOT/$id)" >&2
        exit 2
      fi
    fi
    out=$(request GET "/api/plugins/review?id=$(urlencode "$id")&version=$(urlencode "$version")")
    fail_on_error "$out"
    printf '%s' "$out" | jq '{pluginId: .pluginId, version: .version, pluginStatus: .pluginStatus, security, review}'
    status=$(printf '%s' "$out" | jq -r '.review.status // .security.status // ""')
    case "$status" in
      queued|running|"")
        # A transient failure being retried replaces the generic line; it
        # already says to poll again.
        waiting_for=$(printf '%s' "$out" | jq -r '.security.waitingFor // empty')
        if [ -n "$waiting_for" ]; then
          echo "ob-plugin: $waiting_for" >&2
        else
          review_retry_note retrying "$out" "$id" "$version" ||
          echo "ob-plugin: review still in flight — poll again with: ob-plugin review $id --version $version" >&2
        fi
        exit 3
        ;;
      unreviewed)
        echo "ob-plugin: v$version is listed as unreviewed (automated security review incomplete, users install at their own risk)" >&2
        ;;
      concern)
        exit 1
        ;;
      error)
        review_retry_note final "$out" "$id" "$version" ||
          printf '%s' "$out" | jq -r '(.security.error // .review.error // "") | select(startswith("Review worker stopped")) | "ob-plugin: " + .' >&2
        exit 1
        ;;
    esac
    ;;
  doctor)
    [ $# -eq 1 ] || { usage; exit 2; }
    dir="$1"
    file="$dir/$MANIFEST_FILE"
    # Local Workers have no marketplace or dashboard build. Use the same
    # author validation and payload checks, without executing the module.
    if [ -f "$file" ] && jq -e 'type=="object" and has("worker")' "$file" >/dev/null 2>&1; then
      exec sh "$0" validate "$dir"
    fi
    [ -f "$file" ] || { echo "ob-plugin: missing $file" >&2; exit 2; }
    work=$(mktemp -d)
    trap 'rm -rf "$work"' EXIT
    errors="$work/errors"
    warnings="$work/warnings"
    : > "$errors"
    : > "$warnings"
    body=$(jq -n --slurpfile m "$file" '{manifest: $m[0]}')
    body=$(printf '%s' "$body" | creator_body)
    out=$(request POST /api/plugins/validate "$body")
    if printf '%s' "$out" | jq -e '.ok == true' >/dev/null 2>&1; then
      echo "manifest: ok"
    else
      echo "manifest: invalid"
      printf '%s' "$out" | jq -r '.issues[]? | " - \(.path // "manifest"): \(.message)"'
      exit 1
    fi
    # Size budget first: measured on disk before any build, so an oversize
    # payload is visible before a release is cut (same scan as validate).
    # Doctor proves no vendored declaration: every declared file counts here.
    payload_scan "$dir" "$file"
    vendored_resolve "" "doctor does not prove it; ob-plugin validate does"
    payload_total_check
    budget_table
    repo=$(jq -r '.repo' "$file")
    version=$(jq -r '.version' "$file")
    problems=0
    # raw.githubusercontent 404s on fresh, private, or not-yet-CDN-cached
    # repos; fall back to the GitHub API / git protocol before failing.
    repo_ok=0
    if curl -fsSL -o /dev/null "https://raw.githubusercontent.com/$repo/HEAD/README.md" 2>/dev/null; then
      repo_ok=1
      echo "repo: reachable ($repo)"
    elif command -v gh >/dev/null 2>&1 && gh api "repos/$repo" --jq .full_name >/dev/null 2>&1; then
      repo_ok=1
      echo "repo: reachable ($repo, via gh api — raw.githubusercontent not serving it yet)"
    fi
    if [ "$repo_ok" -eq 0 ]; then
      echo "repo: NOT reachable ($repo)"
      problems=1
    fi
    tag_ok=0
    if curl -fsSL -o /dev/null "https://raw.githubusercontent.com/$repo/v$version/$MANIFEST_FILE" 2>/dev/null; then
      tag_ok=1
      echo "release tag: v$version serves the manifest"
    elif GIT_TERMINAL_PROMPT=0 git ls-remote --tags "https://github.com/$repo.git" "refs/tags/v$version" < /dev/null 2>/dev/null | grep -q "refs/tags/v$version"; then
      tag_ok=1
      echo "release tag: v$version exists (raw.githubusercontent not serving it yet)"
    fi
    if [ "$tag_ok" -eq 0 ]; then
      echo "release tag: v$version missing (push the tag + release before publishing)"
      problems=1
    fi
    author=$(jq -r '(.author // "")' "$file" 2>/dev/null || echo "")
    author_norm=$(printf '%s' "$author" | tr '[:upper:]' '[:lower:]' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
    if [ "$author_norm" = "open-bot agent" ]; then
      echo 'warning: manifest author is still the default "open-bot agent" — set it to your username before publishing'
    fi
    # Soft advisory: a plugin that needs configuration should tell the
    # installing agent how to apply and verify settings.
    needs_guide=0
    if jq -e '((.configs // []) | length > 0) or ((.permissions.vaultCreate // []) | length > 0)' "$file" >/dev/null 2>&1; then
      needs_guide=1
    fi
    if [ "$needs_guide" -eq 1 ]; then
      if [ ! -f "$dir/CONFIG.md" ]; then
        echo "warning: the plugin declares configs/vault keys but ships no CONFIG.md — add one (ob-plugin new scaffolds a template) so the installing agent knows how to apply and verify settings"
      elif grep -q "open-bot config guide placeholder" "$dir/CONFIG.md"; then
        echo "warning: CONFIG.md is still the untouched scaffold template — fill in the real configuration walkthrough before publishing"
      else
        echo "config guide: CONFIG.md ok"
      fi
    fi
    # Guided tour check: graphical app tabs should ship a bilingual guided tour
    # (dashboard.tours + valid non-executable tour JSON in files[]).
    if jq -e 'any((.dashboard.tabs // [])[]; .kind == "app")' "$file" >/dev/null 2>&1; then
      tour_count=$(jq -r '(.dashboard.tours // []) | length' "$file" 2>/dev/null || echo 0)
      if [ "$tour_count" -eq 0 ]; then
        echo "warning: plugin declares a kind:app dashboard tab without dashboard.tours — add a bilingual (en/fr) guided tour (tour.json in files[] with exec:false and dashboard.tours trigger first-open; read the tour skill)"
      else
        tour_bad=0
        for tsrc in $(jq -r '(.dashboard.tours // [])[] | .source // empty' "$file" 2>/dev/null); do
          if [ ! -f "$dir/$tsrc" ] || ! jq -e 'type == "object" and (.steps | type == "array" and length > 0)' "$dir/$tsrc" >/dev/null 2>&1; then
            echo "guided tour: FAILED — $tsrc is missing or invalid tour JSON (needs object with non-empty steps[]; validate with: ob-tour validate \"$dir/$tsrc\" --plugin \"$dir\")"
            tour_bad=1
          fi
        done
        if [ "$tour_bad" -eq 1 ]; then
          problems=$((problems + 1))
        else
          echo "guided tours: $tour_count tour(s) ok"
        fi
      fi
    fi
    # Soft advisory: Bun on the desktop runs .ts natively, so plugin code
    # should be TypeScript; plain JavaScript only for declared vendored npm assets.
    js_files=$(jq -r '
      [ (.dashboard.pages.entry // empty) ] +
      [ (.files // [])[] | select(.vendored == null) | .name, .source ]
      | .[]
      | select(test("\\.(js|mjs|cjs)$"))' "$file" 2>/dev/null | sort -u)
    if [ -n "$js_files" ]; then
      echo "warning: prefer TypeScript over JavaScript for plugin code (Bun runs .ts natively); JavaScript found in:"
      printf '%s\n' "$js_files" | sed 's/^/  - /'
    fi
    # Guard against runtime/bundler config shadowing in files[].
    bad_cfg=$(jq -r '
      (.files // [])[] | .source // empty
      | select(test("(^|/)node_modules(/|$)|(^|/)(tsconfig\\.json|jsconfig\\.json|bunfig\\.toml|\\.bunfig\\.toml|package\\.json)$"; "i"))
    ' "$file" 2>/dev/null || true)
    if [ -n "$bad_cfg" ]; then
      echo "plugin-server: FAILED — forbidden runtime/bundler config or node_modules path in files[]:" >&2
      printf '%s\n' "$bad_cfg" | sed 's/^/  - /' >&2
      problems=$((problems + 1))
    fi
    # Check @open-bot/plugin-server compatibility.minApiVersion and subpath usage.
    page_entry_src=$(jq -r '
      (.dashboard.pages.entry // empty) as $e
      | if $e == "" then empty else ((.files // [])[] | select(.name == $e) | .source) end
    ' "$file" 2>/dev/null | head -n 1)
    subpath_hits=""
    framework_hits=""
    auth_none_hits=""
    for rel in $(jq -r '(.files // [])[] | select(.vendored == null) | .source // empty' "$file" 2>/dev/null); do
      case "$rel" in
        *.ts|*.tsx|*.mts|*.cts|*.js|*.jsx|*.mjs|*.cjs)
          if [ -f "$dir/$rel" ]; then
            if grep -Eq '@open-bot/plugin-server/' "$dir/$rel"; then
              subpath_hits="${subpath_hits}${rel}
"
            fi
            if grep -Eq '["'\'']@open-bot/plugin-server["'\'']' "$dir/$rel"; then
              framework_hits="${framework_hits}${rel}
"
            fi
            if grep -Eq 'auth[[:space:]]*:[[:space:]]*["'\'']none["'\'']' "$dir/$rel"; then
              auth_none_hits="${auth_none_hits}${rel}
"
            fi
          fi
          ;;
      esac
    done
    if [ -n "$subpath_hits" ]; then
      echo "plugin-server: FAILED — subpath imports from @open-bot/plugin-server/* are forbidden:" >&2
      printf '%s' "$subpath_hits" | sed 's/^/  - /' >&2
      problems=$((problems + 1))
    fi
    if [ -n "$framework_hits" ]; then
      min_api=$(jq -r '.compatibility.minApiVersion // empty' "$file" 2>/dev/null)
      min_ok=$(awk -v v="$min_api" 'BEGIN {
        n = split(v, a, ".")
        if (n != 3) { print 0; exit }
        maj = a[1]+0; min = a[2]+0; pat = a[3]+0
        print (maj > 1 || (maj == 1 && min >= 1)) ? 1 : 0
      }')
      if [ "$min_ok" != "1" ]; then
        echo "plugin-server: FAILED — plugin imports @open-bot/plugin-server; declare compatibility.minApiVersion >= 1.1.0" >&2
        problems=$((problems + 1))
      fi
      if [ -n "$auth_none_hits" ]; then
        echo "warning: custom route with auth: \"none\" — will be scrutinized in security review:"
        printf '%s' "$auth_none_hits" | sed 's/^/  - /'
      fi
    fi
    if [ -n "$page_entry_src" ] && [ -f "$dir/$page_entry_src" ]; then
      if [ "$(jq -r '.dashboard.pages.public // false' "$file" 2>/dev/null)" = "true" ] \
        && [ "$(jq -r '(.dashboard.pages.publicRoutes // []) | length' "$file" 2>/dev/null)" = "0" ]; then
        echo "warning: dashboard.pages.public is true without dashboard.pages.publicRoutes — add publicRoutes to narrow public exposure"
      fi
      if [ -f "/opt/open-bot/plugin-compat-test.js" ] && command -v bun >/dev/null 2>&1; then
        if [ -n "$framework_hits" ]; then
          real_dir=$(realpath -- "$dir" 2>/dev/null || true)
          real_entry=$(realpath -- "$dir/$page_entry_src" 2>/dev/null || true)
          if [ "${page_entry_src#/}" != "$page_entry_src" ] \
            || printf '%s\n' "$page_entry_src" | grep -Eq '(^|/)\.\.(/|$)' \
            || printf '%s\n' "$page_entry_src" | grep -Eiq '(^|/)node_modules(/|$)|(^|/)(tsconfig\.json|jsconfig\.json|bunfig\.toml|\.bunfig\.toml|package\.json)$' \
            || [ -L "$dir/$page_entry_src" ] \
            || [ -z "$real_dir" ] || [ -z "$real_entry" ] \
            || [ "${real_entry#"$real_dir"/}" = "$real_entry" ]; then
            echo "compat-test: FAILED — invalid or symlinked entry source $page_entry_src" >&2
            problems=$((problems + 1))
          else
            compat_log=$(mktemp)
            compat_pid=$(jq -r '.id // empty' "$file" 2>/dev/null)
            if (cd "$dir" && ob-sandbox run --timeout 10 --copy -- bun --install=disable --config=/opt/open-bot/empty-bunfig.toml --tsconfig-override=/opt/open-bot/plugin-server-tsconfig.json run /opt/open-bot/plugin-compat-test.js "./$page_entry_src" "$compat_pid") > "$compat_log" 2>&1; then
              echo "compat-test: ok"
            else
              echo "compat-test: FAILED — run: ob-plugin compat-test $dir" >&2
              tail -8 "$compat_log" | cut -c1-500 | sed 's/^/  /' >&2
              problems=$((problems + 1))
            fi
            rm -f "$compat_log"
          fi
        fi
      fi
    fi
    tsc_bin=""
    if [ -x /opt/open-bot/ts/node_modules/.bin/tsc ]; then
      tsc_bin=/opt/open-bot/ts/node_modules/.bin/tsc
    elif command -v tsc >/dev/null 2>&1; then
      tsc_bin=$(command -v tsc)
    fi
    if [ -f "$dir/tsconfig.json" ] && [ -n "$tsc_bin" ]; then
      if (cd "$dir" && ob-sandbox run --copy -- "$tsc_bin" --noEmit -p tsconfig.json) >/dev/null 2>&1; then
        echo "typecheck: ok"
      else
        echo "warning: tsc --noEmit reported TypeScript errors (run: tsc --noEmit -p $dir/tsconfig.json)"
      fi
    fi
    # Soft advisory: frontend files the page server references must be
    # declared in files[] or they never ship — frozen installs cannot load
    # them and the dashboard renders nothing.
    html_missing=0
    for rel in $(find "$dir" -name '*.html' -not -path '*/.git/*' -not -path '*/node_modules/*' 2>/dev/null | sed "s|^$dir/||" | sort); do
      if ! jq -e --arg s "$rel" '[(.files // [])[] | .source] | index($s)' "$file" >/dev/null 2>&1; then
        echo "warning: $rel is not declared in files[] — it will not ship in the release (declare it or the frozen install cannot load it)"
        html_missing=1
      fi
    done
    [ "$html_missing" -eq 1 ] && problems=1
    # Declared-source existence + review-window sizes — the same scan
    # validate runs, reported as problems (details on stderr) and advisories.
    if [ -s "$errors" ]; then
      sed 's/^/  - /' "$errors" >&2
      problems=$((problems + 1))
    fi
    sed 's/^/warning: /' "$warnings"
    # Pre-run the standalone UI build so bundle errors surface pre-publish.
    if [ -n "$ui_entry" ] && command -v bun >/dev/null 2>&1; then
      mkdir -p "$work/build"
      : > "$work/empty-bunfig.toml"
      printf '{}\n' > "$work/empty-tsconfig.json"
      if dashboard_ui_check >"$work/ui-check.log" 2>&1; then
        built=$(find "$work/build" -maxdepth 1 -name '*.html' | head -n 1)
        if [ -n "$built" ]; then
          bundle_bytes=$(wc -c < "$built" | tr -d ' ')
          bundle_line
          if [ "$bundle_bytes" -gt "$UI_BUNDLE_CAP_BYTES" ]; then
            echo "ui build: FAILED — the bundle is $bundle_bytes bytes; the installer's cap is $UI_BUNDLE_CAP_BYTES bytes — inline fewer or smaller assets"
            problems=1
          fi
        else
          echo "ui build: FAILED for $ui_entry — the build produced no HTML file"
          problems=1
        fi
      else
        head -c 800 "$work/ui-check.log" >&2
        echo "ui build: FAILED for $ui_entry — run: ob-plugin validate $dir"
        problems=1
      fi
    elif [ -n "$ui_entry" ]; then
      echo "warning: bun not found — the dashboard UI build and the $UI_BUNDLE_CAP_BYTES-byte bundle cap were not checked"
    fi
    # Run the plugin's own tests when any exist (advisory: doctor is author-
    # invoked, so flaky tests cost the author a look — never a publish gate).
    if command -v bun >/dev/null 2>&1 && ls "$dir"/*.test.ts >/dev/null 2>&1; then
      review_check "$dir"
      test_log=$(mktemp)
      if ! (cd "$dir" && ob-sandbox check --loopback); then
        echo "tests: skipped — private loopback sandbox check failed" >&2
        problems=1
      elif (
        cd "$dir"
        if [ -f /opt/open-bot/empty-bunfig.toml ] && [ -f /opt/open-bot/plugin-server-tsconfig.json ]; then
          ob-sandbox run --loopback --copy -- bun --install=disable --config=/opt/open-bot/empty-bunfig.toml --tsconfig-override=/opt/open-bot/plugin-server-tsconfig.json test
        else
          ob-sandbox run --loopback --copy -- bun --install=disable test
        fi
      ) > "$test_log" 2>&1; then
        echo "tests: ok (private loopback)"
      else
        echo "tests: FAILED — first error and summary (private loopback):" >&2
        {
          grep -aim1 -A6 'error:' "$test_log" || head -8 "$test_log"
          tail -12 "$test_log"
        } | cut -c1-500 | sed 's/^/  /' >&2
        problems=1
      fi
      rm -f "$test_log"
    fi
    # Soft advisory: plugin source ships publicly (GitHub repo + marketplace),
    # so personal information must never be hard-coded in it. The marketplace
    # privacy review rejects publishes that leak it — fix before publishing.
    # Excluded from the scan: lockfiles (machine-generated dependency
    # metadata — versioned specs like lodash@4.17.21 and sha512- integrity
    # digests are not personal data) and test/spec/fixture files (fictitious
    # data is their point; the publish-time AI review still reads them).
    # A space-separated RGB triplet looks like a SIN. Mask colour syntax
    # and recheck the same pattern, keeping the original line if a second
    # match survives (e.g. a phone number in a comment beside the colour).
    privacy_re='[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+|([0-9]{3}[-. ][0-9]{3}[-. ][0-9]{4})|([0-9]{3}[- ][0-9]{3}[- ][0-9]{3})'
    # Only the channels are colour data. Comments and other arguments
    # inside a call (including nested colours in color-mix) stay searchable.
    channel='([01][0-9]{2}|2[0-4][0-9]|25[0-5])'
    triplet="$channel $channel $channel"
    space='(srgb|srgb-linear|display-p3|a98-rgb|prophoto-rgb|rec2020|xyz|xyz-d50|xyz-d65)'
    colour_call="(^|[^a-z0-9_-])((rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(|color\([[:blank:]]*$space[[:blank:]]+)[[:blank:]]*$triplet[[:blank:]]*[)/]"
    # CSS custom properties, setProperty("--x", "...") and JS colour fields.
    quote="[\"'\`]"
    colour_key="(--[a-z0-9_-]+$quote?[[:blank:]]*[:,]|[a-z0-9_\$-]*(rgb|color)[a-z0-9_\$-]*$quote?[[:blank:]]*[:=])"
    colour_value="$quote?$triplet($quote|[[:blank:]]*[,;})/!]|[[:blank:]]*$)"
    privacy_hits=$(grep -rInE \
      "$privacy_re" \
      "$dir" \
      --exclude-dir=node_modules --exclude-dir=.git \
      --exclude-dir=fixtures --exclude-dir=__tests__ \
      --exclude='package-lock.json' --exclude='npm-shrinkwrap.json' \
      --exclude='bun.lock' --exclude='bun.lockb' \
      --exclude='yarn.lock' --exclude='pnpm-lock.yaml' \
      --exclude='*.test.ts' --exclude='*.test.tsx' --exclude='*.spec.ts' \
      2>/dev/null \
      | grep -viE '@(example|sample|test|acme)\.|@(example|sample|test|acme)(\.|,| |$)|example\.(com|org|net|ca)|acme\.|jane\.doe|john\.doe|\.(test|invalid|example|localhost)([^A-Za-z]|$)|@[0-9]+(\.[0-9]+)+|"[^"]*integrity[^"]*": *"(sha512|sha1)-|(sha512|sha256)-[A-Za-z0-9+/=_-]{20,}' \
      | sed -En -e h -e "s~$colour_call~ ~gI" \
          -e "s~$colour_key[[:blank:]]*$colour_value~ ~gI" -e "/$privacy_re/{g;p;}" \
      | head -20 || true)
    if [ -n "$privacy_hits" ]; then
      echo "warning: possible personal information in plugin files — published source is public; use placeholders (example.com, Acme Corp, Alex) and personalize through settings/vault/runtime data instead (see the plugin-privacy skill):"
      printf '%s\n' "$privacy_hits" | sed 's/^/  - /'
    fi
    if [ "$problems" -ne 0 ]; then
      if [ -s "$errors" ]; then
        echo "not ready: $problems problem(s) — fix them before publishing (payload and review-window problems are detailed on stderr)"
      else
        echo "not ready: $problems problem(s) — fix them before publishing"
      fi
      exit 1
    fi
    echo "ready: ob-plugin publish $dir (pass --yes when publishing from a script)"
    ;;
  compat-test)
    [ $# -eq 1 ] || { echo "usage: ob-plugin compat-test <dir|plugin-id>" >&2; exit 2; }
    target="$1"
    runner="/opt/open-bot/plugin-compat-test.js"
    [ -f "$runner" ] || { echo "ob-plugin: $runner not available on this desktop" >&2; exit 1; }
    if [ -d "$target" ]; then
      dir=$(cd "$target" && pwd)
      file="$dir/$MANIFEST_FILE"
      [ -f "$file" ] || { echo "ob-plugin: missing $file" >&2; exit 2; }
      pid=$(jq -r '.id // empty' "$file")
      entry_name=$(jq -r '.dashboard.pages.entry // empty' "$file")
      [ -n "$entry_name" ] || { echo "ob-plugin: plugin has no dashboard.pages.entry" >&2; exit 2; }
      entry_src=$(jq -r --arg e "$entry_name" '(.files // [])[] | select(.name == $e) | .source' "$file" | head -n 1)
      if [ -z "$entry_src" ] || [ "${entry_src#/}" != "$entry_src" ] \
        || printf '%s\n' "$entry_src" | grep -Eq '(^|/)\.\.(/|$)' \
        || printf '%s\n' "$entry_src" | grep -Eiq '(^|/)node_modules(/|$)|(^|/)(tsconfig\.json|jsconfig\.json|bunfig\.toml|\.bunfig\.toml|package\.json)$'; then
        echo "ob-plugin: invalid or forbidden entry source $entry_src" >&2
        exit 2
      fi
      real_dir=$(realpath -- "$dir" 2>/dev/null || true)
      real_entry=$(realpath -- "$dir/$entry_src" 2>/dev/null || true)
      if [ ! -f "$dir/$entry_src" ] || [ -L "$dir/$entry_src" ] || [ -z "$real_dir" ] || [ -z "$real_entry" ] || [ "${real_entry#"$real_dir"/}" = "$real_entry" ]; then
        echo "ob-plugin: missing or symlinked entry source $entry_src" >&2
        exit 2
      fi
      (cd "$dir" && ob-sandbox run --timeout 10 --copy -- bun --install=disable --config=/opt/open-bot/empty-bunfig.toml --tsconfig-override=/opt/open-bot/plugin-server-tsconfig.json run "$runner" "./$entry_src" "$pid")
    else
      inst=$(request GET "/api/plugins/installed")
      fail_on_error "$inst"
      row=$(printf '%s' "$inst" | jq -c --arg id "$target" '.plugins[]? | select(.pluginId == $id)' | head -n 1)
      [ -n "$row" ] || { echo "ob-plugin: plugin $target is not installed" >&2; exit 1; }
      entry_name=$(printf '%s' "$row" | jq -r '.manifest.dashboard.pages.entry // empty')
      [ -n "$entry_name" ] || { echo "ob-plugin: plugin $target has no dashboard.pages.entry" >&2; exit 2; }
      src_kind=$(printf '%s' "$row" | jq -r '.source // empty')
      local_path=$(printf '%s' "$row" | jq -r '.localPath // empty')
      stage=$(mktemp -d /tmp/ob-compat-XXXXXX)
      trap 'rm -rf "$stage"' EXIT
      if [ "$src_kind" = "local" ] && [ -n "$local_path" ]; then
        snap=$(printf '%s' "$row" | jq -r '.reviewSnapshot // empty')
        root="${snap:-$local_path}"
        real_root=$(realpath -- "$root" 2>/dev/null || true)
        [ -n "$real_root" ] && [ -d "$real_root" ] || { echo "ob-plugin: invalid plugin directory $root" >&2; exit 1; }
        entry_src=$(printf '%s' "$row" | jq -r --arg e "$entry_name" '(.manifest.files // [])[] | select(.name == $e) | .source' | head -n 1)
        if [ -z "$entry_src" ] || [ "${entry_src#/}" != "$entry_src" ] || printf '%s\n' "$entry_src" | grep -Eq '(^|/)\.\.(/|$)'; then
          echo "ob-plugin: invalid entry source $entry_src" >&2
          exit 1
        fi
        [ -f "$root/$entry_src" ] && [ ! -L "$root/$entry_src" ] || { echo "ob-plugin: missing entry source $root/$entry_src" >&2; exit 1; }
        printf '%s' "$row" | jq -r '(.manifest.files // [])[] | .source // empty' | while IFS= read -r rel; do
          [ -n "$rel" ] || continue
          [ "${rel#/}" = "$rel" ] || continue
          printf '%s\n' "$rel" | grep -Eq '(^|/)\.\.(/|$)' && continue
          printf '%s\n' "$rel" | grep -Eiq '(^|/)node_modules(/|$)|(^|/)(tsconfig\.json|jsconfig\.json|bunfig\.toml|\.bunfig\.toml|package\.json)$' && continue
          [ -f "$root/$rel" ] && [ ! -L "$root/$rel" ] || continue
          real_src=$(realpath -- "$root/$rel" 2>/dev/null || true)
          case "$real_src" in
            "$real_root"/*)
              mkdir -p -- "$stage/$(dirname -- "$rel")"
              cp -f -- "$real_src" "$stage/$rel"
              ;;
          esac
        done
        (cd "$stage" && ob-sandbox run --timeout 10 --copy -- bun --install=disable --config=/opt/open-bot/empty-bunfig.toml --tsconfig-override=/opt/open-bot/plugin-server-tsconfig.json run "$runner" "./$entry_src" "$target")
      else
        bin="/usr/local/bin/ob-plugin-$target-$entry_name"
        [ -f "$bin" ] && [ ! -L "$bin" ] || { echo "ob-plugin: installed page entry $bin not found" >&2; exit 1; }
        cp -f -- "$bin" "$stage/entry.js"
        (cd "$stage" && ob-sandbox run --timeout 10 --copy -- bun --install=disable --config=/opt/open-bot/empty-bunfig.toml --tsconfig-override=/opt/open-bot/plugin-server-tsconfig.json run "$runner" "./entry.js" "$target")
      fi
    fi
    ;;
  vendored)
    case "${1:-}" in
      find) [ $# -eq 2 ] || { usage; exit 2; }; out=$(request GET "/api/plugins/vendored?q=$(urlencode "$2")") ;;
      list) filter=""; if [ $# -gt 1 ]; then [ $# -eq 3 ] && [ "$2" = --status ] || { usage; exit 2; }; filter="?status=$(urlencode "$3")"; fi; out=$(request GET "/api/plugins/vendored$filter") ;;
      info|request)
        spec=${2:-}; name=${spec%@*}; version=${spec##*@}
        [ -n "$name" ] && [ -n "$version" ] && [ "$name" != "$spec" ] || { usage; exit 2; }
        if [ "$1" = info ]; then
          out=$(request GET "/api/plugins/vendored?name=$(urlencode "$name")&version=$(urlencode "$version")")
        else
          if [ $# -eq 4 ] && [ "$3" = --path ]; then file=$4
          elif [ $# -eq 2 ] && [ -f open-bot.plugin.json ]; then
            file=$(jq -r --arg n "$name" --arg v "$version" '[.files[]?.vendored | select(.name==$n and .version==$v) | .path] | unique | if length==1 then .[0] else empty end' open-bot.plugin.json)
          else file=""; fi
          [ -n "$file" ] || { echo 'Specify one package file using --path FILE' >&2; exit 2; }
          out=$(request POST /api/plugins/vendored/request "$(jq -nc --arg name "$name" --arg version "$version" --arg path "$file" '{name:$name,version:$version,path:$path}')")
        fi ;;
      *) usage; exit 2 ;;
    esac
    fail_on_error "$out"
    printf '%s\n' "$out" | jq .
    ;;
  search)
    query="${1:-}"
    if [ -n "$query" ]; then
      out=$(request GET "/api/plugins/market?q=$(urlencode "$query")")
    else
      out=$(request GET /api/plugins/market)
    fi
    fail_on_error "$out"
    printf '%s' "$out" | jq -r '.plugins[]? | "- \(.id) v\(.version) [\(.status)\(if .securityStatus == "unreviewed" then ", unreviewed" else "" end)] \(.name) — \(.description)\(if .downloads then " (\(.downloads) installs)" else "" end)\(if .trust and ((.trust.trustworthy // 0) > 0 or (.trust.untrustworthy // 0) > 0) then " [trust: +\(.trust.trustworthy // 0)/-\(.trust.untrustworthy // 0)]" else "" end)\(if (.priceCents // 0) > 0 then " [premium $\(.priceCents / 100 | floor).\(.priceCents % 100 | tostring | if length < 2 then "0" + . else . end)]" else "" end)"'
    ;;
  info)
    [ $# -eq 1 ] || { usage; exit 2; }
    out=$(request GET "/api/plugins/market/$(urlencode "$1")")
    fail_on_error "$out"
    printf '%s' "$out" | jq '{id: .plugin.id, name: .plugin.name, version: .plugin.version, status: .plugin.status, description: .plugin.description, author: .plugin.author, repo: .plugin.repo, category: .plugin.category, tags: .plugin.tags, downloads: .plugin.downloads, priceCents: .plugin.priceCents, trust: (.trust // null), versions: [.versions[].version | . + (if test("^[0-9]+\\.[0-9]+\\.[0-9]+$") then "" else " (dev)" end)], review: {latest: (.security.status // null), versions: [.versions[] | {version, status: (.securityStatus // null)}]}}'
    ;;
  services)
    [ $# -eq 0 ] || { usage; exit 2; }
    out=$(request GET /api/plugins/services)
    fail_on_error "$out"
    printf '%s' "$out" | jq .
    ;;
  dependencies|dependents|history|check)
    if [ "$cmd" = check ]; then
      [ $# -eq 0 ] || { usage; exit 2; }
    else
      [ $# -eq 1 ] || { usage; exit 2; }
    fi
    out=$(request GET /api/plugins/dependencies)
    fail_on_error "$out"
    case "$cmd" in
      dependencies) printf '%s' "$out" | jq --arg id "$1" '[.locks[] | select(.consumer==$id)]' ;;
      dependents) printf '%s' "$out" | jq --arg id "$1" '[.locks[] | select(.provider==$id)]' ;;
      history) printf '%s' "$out" | jq --arg id "$1" '[.history[] | select(.pluginId==$id)]' ;;
      check)
        printf '%s' "$out" | jq '{locks,pinned}'
        printf '%s' "$out" | jq -e 'all(.locks[]; .optional or .status=="ok")' >/dev/null || exit 1 ;;
    esac
    ;;
  install)
    path=""
    id=""
    version=""
    yes=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --path) [ $# -ge 2 ] || { usage; exit 2; }; path="$2"; shift 2 ;;
        --version) [ $# -ge 2 ] || { usage; exit 2; }; version="$2"; shift 2 ;;
        --yes) yes=1; shift ;;
        --preview) plan_preview=true; shift ;;
        --approve-plan) [ $# -ge 2 ] || { usage; exit 2; }; plan_digest="$2"; yes=1; shift 2 ;;
        --override) plan_override=true; shift ;;
        --allow-unreviewed)
          echo "ob-plugin: unreviewed plugins cannot be installed by the desktop agent — open the open-bot Dashboard (Plugins → Marketplace) to review the risk warning and install it yourself." >&2
          exit 2
          ;;
        -*) echo "unknown option: $1" >&2; usage; exit 2 ;;
        *)
          if [ -n "$id" ]; then
            echo "ob-plugin: unexpected argument: $1" >&2
            usage
            exit 2
          fi
          id="$1"
          shift
          ;;
      esac
    done
    validate_plan_options
    if [ -n "$path" ] && { [ -n "$id" ] || [ -n "$version" ]; }; then
      echo "ob-plugin: --path cannot be combined with an id or --version" >&2
      exit 2
    fi
    if [ -z "$path" ] && [ -z "$id" ]; then
      usage
      exit 2
    fi
    confirm=false
    [ "$yes" -eq 1 ] && confirm=true
    if [ -n "$path" ]; then
      [ -d "$path" ] || { echo "ob-plugin: not a directory: $path" >&2; exit 2; }
      [ -f "$path/$MANIFEST_FILE" ] || { echo "ob-plugin: missing $path/$MANIFEST_FILE" >&2; exit 2; }
      abs=$(realpath "$path") || { echo "ob-plugin: cannot resolve $path" >&2; exit 2; }
      body=$(jq -n --arg path "$abs" --argjson confirm "$confirm" '{path: $path, confirm: $confirm}')
    else
      version_json="null"
      [ -n "$version" ] && version_json=$(jq -Rn --arg v "$version" '$v')
      body=$(jq -n --arg id "$id" --argjson v "$version_json" --argjson confirm "$confirm" '{pluginId: $id, version: $v, confirm: $confirm}')
    fi
    echo "installing..." >&2
    out=$(install_request "$body")
    install_pending "$out"
    purchase_gate "$out"
    unreviewed_human_gate "$out"
    fail_on_error "$out"
    if printf '%s' "$out" | jq -e '.needsConfirm == true' >/dev/null 2>&1; then
      echo "this plugin needs confirmation (policy: manual):"
      printf '%s' "$out" | jq -r '.permissions[] | " - " + .'
      if printf '%s' "$out" | jq -e '.setupCommands | length > 0' >/dev/null 2>&1; then
        echo "setup commands (run as root in this desktop at install and on every desktop start):"
        printf '%s' "$out" | jq -r '.setupCommands[] | "   $ \(.)"'
      fi
      if [ ! -t 0 ]; then
        echo "ob-plugin: install needs confirmation but stdin is not a terminal — re-run with --yes" >&2
        exit 2
      fi
      printf 'install? [y/N] '
      read -r answer
      case "$answer" in
        y|Y|yes|Yes)
          if [ -n "$path" ]; then
            body=$(jq -n --arg path "$abs" '{path: $path, confirm: true}')
          else
            body=$(jq -n --arg id "$id" --argjson v "$version_json" '{pluginId: $id, version: $v, confirm: true}')
          fi
          echo "installing..." >&2
          out=$(install_request "$body")
          install_pending "$out"
          purchase_gate "$out"
          unreviewed_human_gate "$out"
          fail_on_error "$out"
          ;;
        *) echo "cancelled"; exit 1 ;;
      esac
    fi
    page_warn "$out"
    init_warn "$out"
    mcp_warn "$out"
    warnings_warn "$out"
    # Preserve the install receipt on stdout and never register preview,
    # marketplace, temporary or nested checkouts.
    if [ -n "$path" ] && [ "$plan_preview" = false ] && [ "${abs%/*}" = "$CREATE_ROOT" ] &&
       printf '%s' "$out" | jq -e '.plugin.pluginId and .plugin.source == "local"' >/dev/null; then
      ensure_plugin_project "$abs" existing >&2 || :
    fi
    printf '%s' "$out" | jq '{pluginId: .plugin.pluginId, version: .plugin.version, name: .plugin.name, source: (.plugin.source // "marketplace"), page: (.plugin.page // null), setupOk: (if .plugin.init then .plugin.init.ok else null end), operation: (.operation // null), shortcuts: [.plugin.shortcuts[]? | select(.name != .declared)]}'
    ;;
  install-status)
    [ $# -eq 1 ] || { usage; exit 2; }
    out=$(request GET "/api/plugins/install-status/$(urlencode "$1")" "" 10)
    install_pending "$out"
    printf '%s\n' "$out" | jq .
    fail_on_error "$out"
    if printf '%s' "$out" | jq -e '.operation.state == "failed"' >/dev/null 2>&1; then exit 1; fi
    page_warn "$out"
    init_warn "$out"
    mcp_warn "$out"
    warnings_warn "$out"
    ;;
  status)
    [ $# -eq 1 ] || { usage; exit 2; }
    out=$(request GET /api/plugins/installed)
    fail_on_error "$out"
    printf '%s' "$out" | jq -er --arg id "$1" '
      first(.plugins[] | select(.pluginId == $id)) // error("plugin is not installed") |
      "\(.pluginId) v\(.version) · \(if .enabled then "enabled" else "paused" end)",
      (if .manifest.worker then
        "Worker · no desktop wake",
        (if .manifest.worker.objects[0].version == 2 then
          "ROOMS · rooms.v2 · count and peak · membership and increment, optional decrement and reset alarm",
          (if .manifest.worker.socket then
            "Owner-only WebSocket /rooms · openbot.rooms.v2 · count and peak events"
          else empty end)
        elif .manifest.worker.objects then
          "ROOMS · rooms.v1 · requires room membership, increment and alarm grants",
          (if .manifest.worker.socket then
            "Owner-only WebSocket /rooms · openbot.rooms.v1 · increment and count events"
          else empty end)
        elif .workerStatus then
          "\(.workerStatus.route) · \(.workerStatus.permission) · \(if .workerStatus.granted then "granted" else "owner grant required" end)"
        else empty end),
        "Owner checks placement and credentials in Config → Workers."
      else empty end)'
    ;;
  list)
    out=$(request GET /api/plugins/installed)
    fail_on_error "$out"
    printf '%s' "$out" | jq -r '
      def warning_marker:
        if any(.warnings[]?; startswith("OpenViking ") or startswith("plugin skill ")) then
          " (skill sync warning — re-run the install)"
        elif ((.warnings // []) | length) > 0 then
          " (install warning — check Config → Plugins)"
        else "" end;
      .plugins[] | "- \(.pluginId) v\(.version)\(if .updateAvailable then " -> v\(.updateAvailable) available" else "" end)\(if .source == "local" then " (local)" else "" end)\(if .enabled then "" else " (disabled)" end)\(if .managed then " (team pack)" else "" end)\(if .packReleased then " (pack removed)" else "" end)\(if .init and .init.ok == false then " (setup failed — ob-plugin setup \(.pluginId))" else "" end)\(warning_marker) \(.name) — \(.description)"'
    ;;
  outdated)
    out=$(request GET /api/plugins/installed)
    fail_on_error "$out"
    count=$(printf '%s' "$out" | jq '[.plugins[] | select(.updateAvailable)] | length')
    if [ "$count" = "0" ]; then
      echo "all installed plugins are up to date"
    else
      printf '%s' "$out" | jq -r '.plugins[] | select(.updateAvailable) | "- \(.pluginId): v\(.version) -> v\(.updateAvailable)"'
    fi
    # An install a team pack provides is not compared here: the pack decides
    # its version, and the marketplace is asked from the pack.
    held=$(printf '%s' "$out" | jq '[.plugins[] | select(.managed)] | length')
    if [ "$held" -gt 0 ]; then
      echo "ob-plugin: $held installed plugin(s) come from a team pack and are updated from the pack, for every recipient at once (ob-pack releases <pack ID>, then ob-pack update <pack ID> <plugin> on an administrator desktop; the pack skill)" >&2
    fi
    ;;
  update|rollback)
    [ $# -ge 1 ] || { usage; exit 2; }
    plugin_id="$1"
    shift
    target=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --preview) plan_preview=true; shift ;;
        --approve-plan) [ $# -ge 2 ] || { usage; exit 2; }; plan_digest="$2"; shift 2 ;;
        --override) plan_override=true; shift ;;
        --version) [ "$cmd" = update ] && [ $# -ge 2 ] || { usage; exit 2; }; target="$2"; shift 2 ;;
        -*) usage; exit 2 ;;
        *) [ -z "$target" ] || { usage; exit 2; }; target="$1"; shift ;;
      esac
    done
    validate_plan_options
    if [ "$cmd" = rollback ]; then
      if [ -z "$target" ]; then
        report=$(request GET /api/plugins/dependencies)
        fail_on_error "$report"
        target=$(printf '%s' "$report" | jq -r --arg id "$plugin_id" '[.history[] | select(.pluginId==$id)][0].id // empty')
      fi
      [ -n "$target" ] || { echo "ob-plugin: no recovery point for $plugin_id" >&2; exit 1; }
      body=$(jq -n --arg id "$plugin_id" --arg point "$target" '{pluginId:$id,rollback:$point,confirm:true}')
      out=$(install_request "$body")
      install_pending "$out"
      fail_on_error "$out"
      printf '%s' "$out" | jq '{pluginId:.plugin.pluginId,version:.plugin.version,operation}'
      exit 0
    fi
    # The installed list, for the two things this verb reads off it: whether a
    # team pack provides the plugin, and the newest version when none is
    # pinned. A pinned version needs neither: an unreadable list is then left
    # to the install request to report, as it always did.
    list_path=/api/plugins/installed
    if [ "$plan_preview" = true ] || [ -n "$plan_digest" ]; then list_path="$list_path?preview=1"; fi
    out=$(request GET "$list_path") || out=""
    if [ -n "$out" ] && ! printf '%s' "$out" | jq -e '(.plugins | type) == "array"' >/dev/null 2>&1; then
      [ -n "$target" ] || fail_on_error "$out"
      out=""
    fi
    # An install a team pack provides is the pack's: no desktop changes it in
    # place, not even with a version pinned here. The pack moves it, and every
    # recipient follows at their sync.
    held=$(printf '%s' "$out" | jq -r --arg id "$plugin_id" '(.plugins // [])[] | select(.pluginId == $id) | if .managed then "team pack" else empty end')
    if [ "$held" = "team pack" ]; then
      echo "ob-plugin: $plugin_id is managed by a team pack: its version is the pack's, and no desktop changes it in place" >&2
      echo "  on an administrator desktop: ob-pack update <pack ID> $plugin_id moves it for every recipient (the pack skill; ob-pack list names the packs)" >&2
      echo "  anywhere else: ask a team administrator to update it from the pack" >&2
      exit 1
    fi
    if [ -z "$target" ]; then
      [ -n "$out" ] || out=$(request GET "$list_path")
      fail_on_error "$out"
      target=$(printf '%s' "$out" | jq -r --arg id "$plugin_id" '.plugins[] | select(.pluginId == $id) | .updateAvailable // empty')
      if [ -z "$target" ]; then
        echo "ob-plugin: $plugin_id is up to date (pin one with: ob-plugin update $plugin_id VERSION)"
        exit 0
      fi
    fi
    body=$(jq -n --arg id "$plugin_id" --arg v "$target" '{pluginId: $id, version: $v, confirm: true}')
    echo "installing v$target (skill indexing on OpenViking can take up to ~2 min)..." >&2
    out=$(install_request "$body")
    install_pending "$out"
    purchase_gate "$out"
    unreviewed_human_gate "$out"
    fail_on_error "$out"
    page_warn "$out"
    init_warn "$out"
    mcp_warn "$out"
    warnings_warn "$out"
    printf '%s' "$out" | jq '{pluginId: .plugin.pluginId, version: .plugin.version, page: (.plugin.page // null), setupOk: (if .plugin.init then .plugin.init.ok else null end), operation: (.operation // null)}'
    ;;
  inspect)
    [ $# -eq 1 ] || { usage; exit 2; }
    out=$(request GET "/api/plugins/installed/$(urlencode "$1")/inspect")
    fail_on_error "$out"
    printf '%s\n' "$out" | jq .
    ;;
  ask-trust|trust-request)
    id=""
    verdict=""
    analysis=""
    reason=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --verdict) [ $# -ge 2 ] || { usage; exit 2; }; verdict="$2"; shift 2 ;;
        --analysis|--summary) [ $# -ge 2 ] || { usage; exit 2; }; analysis="$2"; shift 2 ;;
        --reason) [ $# -ge 2 ] || { usage; exit 2; }; reason="$2"; shift 2 ;;
        -*) echo "unknown option: $1" >&2; usage; exit 2 ;;
        *)
          if [ -n "$id" ]; then
            echo "ob-plugin: unexpected argument: $1" >&2
            usage
            exit 2
          fi
          id="$1"
          shift
          ;;
      esac
    done
    if [ -z "$id" ] || [ -z "$verdict" ] || [ -z "$analysis" ]; then
      echo "ob-plugin: usage: ob-plugin ask-trust ID --verdict trustworthy|untrustworthy --analysis TEXT [--reason TEXT]" >&2
      exit 2
    fi
    body=$(jq -n --arg id "$id" --arg verdict "$verdict" --arg analysis "$analysis" --arg reason "$reason" '{pluginId: $id, recommendedVerdict: $verdict, analysis: $analysis} + (if ($reason | length) > 0 then {suggestedReason: $reason} else {} end)')
    out=$(request POST /api/plugins/trust-requests "$body")
    fail_on_error "$out"
    printf '%s\n' "$out" | jq .
    echo "ob-plugin: trust rating request sent to the user's dashboard — the user must review and confirm it there (agents cannot vote directly)." >&2
    ;;
  remove)
    [ $# -eq 1 ] || { usage; exit 2; }
    out=$(request DELETE "/api/plugins/installed/$(urlencode "$1")")
    fail_on_error "$out"
    echo "removed $1"
    ;;
  enable|disable)
    [ $# -eq 1 ] || { usage; exit 2; }
    out=$(request POST "/api/plugins/installed/$(urlencode "$1")/$cmd")
    fail_on_error "$out"
    echo "$cmd $1"
    ;;
  setup)
    [ $# -eq 1 ] || { usage; exit 2; }
    out=$(request POST "/api/plugins/installed/$(urlencode "$1")/setup")
    fail_on_error "$out"
    echo "setup re-run for $1"
    ;;
  page)
    [ $# -eq 1 ] || { usage; exit 2; }
    out=$(request GET "/api/plugins/installed/$(urlencode "$1")/page")
    fail_on_error "$out"
    printf '%s' "$out" | jq '{pluginId, enabled, running, starting, alwaysOn, port, pid, desktop, note}'
    if printf '%s' "$out" | jq -e '.running == true' >/dev/null 2>&1; then
      printf '%s' "$out" | jq -r '"loopback: http://127.0.0.1:\(.port)/  (click-test: ob-chrome navigate http://127.0.0.1:\(.port)/ — log: ~/.open-bot/pages/\(.pluginId).log)"' >&2
    else
      note=$(printf '%s' "$out" | jq -r '.note // empty')
      if [ -n "$note" ]; then
        echo "ob-plugin: $note" >&2
      fi
      # An always-on server, or one still starting, is not the agent's to
      # relaunch: it comes up by itself.
      if printf '%s' "$out" | jq -e '.starting == true or .alwaysOn == true' >/dev/null 2>&1; then
        :
      else
        echo "ob-plugin: page server is not running (try ob-plugin restart $1; log: ~/.open-bot/pages/$1.log)" >&2
      fi
    fi
    ;;
  restart)
    [ $# -eq 1 ] || { usage; exit 2; }
    out=$(request POST "/api/plugins/installed/$(urlencode "$1")/page/restart")
    fail_on_error "$out"
    port=$(printf '%s' "$out" | jq -r '.port')
    case "$(printf '%s' "$out" | jq -r '.source // ""')" in
      local)
        echo "page server for $1 restarted on port $port (local install — review and reinstall to apply edits)"
        ;;
      *)
        echo "page server for $1 restarted on port $port (marketplace install serves the frozen copy — restart lands edits)"
        ;;
    esac
    ;;
  owner-token)
    [ $# -ge 1 ] && [ $# -le 2 ] || { usage; exit 2; }
    if [ "${2:-}" = "--rotate" ]; then
      out=$(request POST "/api/plugins/installed/$(urlencode "$1")/page/owner-token/rotate")
    elif [ $# -eq 1 ]; then
      out=$(request GET "/api/plugins/installed/$(urlencode "$1")/page/owner-token")
    else
      usage; exit 2
    fi
    fail_on_error "$out"
    printf '%s' "$out" | jq '{pluginId, port, base, header, ownerToken}'
    ;;
  endpoint)
    [ $# -ge 1 ] || { usage; exit 2; }
    id="$1"
    shift
    hook="/api/plugins/installed/$(urlencode "$id")/webhook"
    no_surface() {
      echo "ob-plugin: $id has no public endpoint (manifest dashboard.pages.public is not enabled)" >&2
      exit 1
    }
    case "${1:-show}" in
      show)
        out=$(request GET "$hook")
        fail_on_error "$out"
        printf '%s' "$out" | jq -e '.enabled == false' >/dev/null 2>&1 && no_surface
        printf '%s' "$out" | jq --arg id "$id" --arg base "$BASE" \
          '{pluginId: $id, enabled, secured, secret: (.secret // null), url: (.publicUrl // ($base + .path))}'
        if printf '%s' "$out" | jq -e '.secured == true' >/dev/null 2>&1; then
          echo "test: curl -s -H \"X-Open-Bot-Webhook-Secret: \$(ob-plugin endpoint $id secret)\" \"\$(ob-plugin endpoint $id url)\"" >&2
          echo "send the secret as the X-Open-Bot-Webhook-Secret header — the ?secret= query form is deprecated (it leaks into access logs and Referer headers)" >&2
        fi
        ;;
      url)
        out=$(request GET "$hook")
        fail_on_error "$out"
        printf '%s' "$out" | jq -e '.enabled == false' >/dev/null 2>&1 && no_surface
        if printf '%s' "$out" | jq -e '.publicUrl' >/dev/null 2>&1; then
          printf '%s\n' "$(printf '%s' "$out" | jq -r '.publicUrl')"
        else
          printf '%s\n' "$(printf '%s' "$out" | jq -r --arg base "$BASE" '($base + .path)')"
          echo "ob-plugin: internal control URL (set OPEN_BOT_PUBLIC_URL on the control plane for the shareable public origin)" >&2
        fi
        ;;
      secret)
        shift
        if [ $# -eq 0 ]; then
          out=$(request GET "$hook")
          fail_on_error "$out"
          secret=$(printf '%s' "$out" | jq -r '.secret // empty')
          if [ -z "$secret" ]; then
            echo "ob-plugin: no secret set for $id (endpoint is public)" >&2
            exit 1
          fi
          printf '%s\n' "$secret"
        elif [ "$1" = "--generate" ]; then
          secret=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
          out=$(request POST "$hook" "$(jq -n --arg s "$secret" '{secret: $s}')")
          fail_on_error "$out"
          printf '%s\n' "$secret"
        elif [ "$1" = "clear" ]; then
          out=$(request POST "$hook" '{"secret": ""}')
          fail_on_error "$out"
          echo "secret removed — $id endpoint is public"
        else
          secret="$1"
          out=$(request POST "$hook" "$(jq -n --arg s "$secret" '{secret: $s}')")
          fail_on_error "$out"
          echo "secret set for $id"
        fi
        ;;
      clear)
        out=$(request POST "$hook" '{"secret": ""}')
        fail_on_error "$out"
        echo "secret removed — $id endpoint is public"
        ;;
      --verify)
        # Bounded above the route's own budgets (5 s build + 20 s per request).
        out=$(request GET "/api/plugins/installed/$(urlencode "$id")/endpoint/verify" "" 75) || exit 1
        # An older control plane has no such route and answers the generic
        # "not found"; this route's own refusals say what is missing.
        if [ "$(printf '%s' "$out" | jq -r 'if type == "object" then (.error // empty) else empty end' 2>/dev/null)" = "not found" ]; then
          echo "ob-plugin: control plane older than this CLI — update it first" >&2
          exit 1
        fi
        fail_on_error "$out"
        printf '%s' "$out" | jq -r '
          "origin: \(if .publicOrigin == "" then "(none configured)" else .publicOrigin end)",
          (if .build.matches then "build: match (\(.build.local))"
           elif .build.public != null then "build: MISMATCH — public \(.build.public), this control plane \(.build.local)"
           else "build: not checked — \(.build.error // "unknown")" end),
          "route: \(.route // "(none)")",
          "status: internal \(.internal.status // "no answer"), public \(.public.status // "no answer")",
          (.notes[] | "note: " + .),
          "verdict: \(if .ok then "ok" else "FAILED" end)"'
        printf '%s' "$out" | jq -c .
        printf '%s' "$out" | jq -e '.ok == true' >/dev/null 2>&1 || exit 1
        ;;
      *)
        echo "unknown subcommand: $1" >&2
        usage
        exit 2
        ;;
    esac
    ;;
  guide)
    [ $# -eq 1 ] || { usage; exit 2; }
    guide_file="$HOME/.config/open-bot/plugin-$1.CONFIG.md"
    if [ ! -f "$guide_file" ]; then
      echo "ob-plugin: no config guide for $1 (the plugin ships no CONFIG.md)" >&2
      exit 1
    fi
    cat "$guide_file"
    ;;
  settings)
    [ $# -ge 1 ] || { usage; exit 2; }
    id="$1"
    shift
    if [ $# -eq 0 ]; then
      out=$(request GET "/api/plugins/installed")
      fail_on_error "$out"
      settings_hint="$HOME/.config/open-bot/plugin-$id.CONFIG.md"
      [ -f "$settings_hint" ] &&
        echo "config guide: $settings_hint (ob-plugin guide $id)" >&2
      printf '%s' "$out" | jq --arg id "$id" \
        '.plugins[] | select(.pluginId == $id) | . as $p | .manifest.configs[]? | . as $c |
         (($p.settings // {})[$c.key]) as $v |
         ((.type == "secret") or .secret) as $secret |
         {key: .key, label: .label, type: (.type // (if .secret then "secret" else "string" end)), options: (.options // []),
          "default": (if $secret then "(hidden)" else .def end),
          value: (if $secret then
                    if $v != null or (($p.savedSecretKeys // []) | index($c.key)) != null then "(saved, hidden)"
                    elif $p.savedSecretKeys == null then "(unknown, hidden)"
                    else null end
                  else $v end)}'
      exit 0
    fi
    settings='{}'
    clears='[]'
    for pair in "$@"; do
      key=${pair%%=*}
      value=${pair#*=}
      [ "$key" != "$pair" ] || { echo "ob-plugin: expected key=value, got $pair" >&2; exit 2; }
      # KEY= (empty value) clears the saved setting outright — including
      # secret-typed ones, which the PUT route keeps when "" arrives inside
      # settings (the dashboard resends every key on each save).
      if [ -z "$value" ]; then
        clears=$(printf '%s' "$clears" | jq --arg k "$key" '. + [$k]')
      else
        settings=$(printf '%s' "$settings" | jq --arg k "$key" --arg v "$value" '. + {($k): $v}')
      fi
    done
    current=$(request GET /api/plugins/installed)
    fail_on_error "$current"
    rev=$(printf '%s' "$current" | jq -r --arg id "$id" '.plugins[]? | select(.pluginId==$id) | .settingsVersion // empty')
    body=$(jq -n --argjson s "$settings" --argjson c "$clears" --arg r "$rev" '{settings: $s, clear: $c} + (if $r!="" then {revision:$r} else {} end)')
    out=$(request PUT "/api/plugins/installed/$(urlencode "$id")/settings" "$body" 45)
    fail_on_error "$out"
    echo "updated settings for $id"
    ;;
  vault)
    [ $# -ge 1 ] || { usage; exit 2; }
    id="$1"
    shift
    if [ $# -eq 0 ]; then
      out=$(request GET "/api/plugins/installed/$(urlencode "$id")/vault")
      fail_on_error "$out"
      vault_hint="$HOME/.config/open-bot/plugin-$id.CONFIG.md"
      [ -f "$vault_hint" ] &&
        echo "config guide: $vault_hint (ob-plugin guide $id)" >&2
      printf '%s' "$out" | jq -r '.slugs[] | "\(.slug): \(if .hasKey then "key saved" else "empty" end)"'
      exit 0
    fi
    pair="$1"
    shift
    slug=${pair%%=*}
    value=${pair#*=}
    [ "$slug" != "$pair" ] || { echo "ob-plugin: expected SLUG=value, got $pair" >&2; exit 2; }
    account=""
    url=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --account) [ $# -ge 2 ] || { usage; exit 2; }; account="$2"; shift 2 ;;
        --url) [ $# -ge 2 ] || { usage; exit 2; }; url="$2"; shift 2 ;;
        *) echo "unknown option: $1" >&2; usage; exit 2 ;;
      esac
    done
    current=$(request GET "/api/plugins/installed/$(urlencode "$id")/vault")
    fail_on_error "$current"
    rev=$(printf '%s' "$current" | jq -r --arg slug "$slug" '.slugs[]? | select(.slug==$slug) | .revision // empty')
    body=$(jq -n --arg r "$rev" --arg s "$slug" --arg k "$value" --arg a "$account" --arg u "$url" \
      '{slug: $s, value: {apiKey: $k, accountId: $a, baseUrl: $u}} + (if $r!="" then {revision:$r} else {} end)')
    out=$(request POST "/api/plugins/installed/$(urlencode "$id")/vault" "$body" 45)
    fail_on_error "$out"
    echo "vault $slug saved for $id"
    ;;
  issue)
    [ $# -ge 2 ] || { usage; exit 2; }
    id="$1"
    title="$2"
    body_text="${3:-}"
    body=$(jq -n --arg id "$id" --arg t "$title" --arg b "$body_text" '{pluginId: $id, title: $t, body: $b}')
    out=$(request POST /api/plugins/issue "$body")
    fail_on_error "$out"
    printf '%s' "$out" | jq '{number, url}'
    ;;
  notify)
    [ $# -ge 2 ] || { usage; exit 2; }
    plugin_id="$1"
    title="$2"
    shift 2
    command_id='' tag='' progress=''
    while [ $# -gt 0 ]; do
      case "$1" in
        --command|--tag|--progress)
          [ $# -ge 2 ] && [ -n "$2" ] || { usage; exit 2; }
          case "$1" in
            --command) command_id="$2" ;;
            --tag) tag="$2" ;;
            --progress) case "$2" in [0-9]|[1-9][0-9]|100) progress="$2" ;; *) usage; exit 2 ;; esac ;;
          esac
          shift 2 ;;
        --) shift; break ;;
        *) break ;;
      esac
    done
    text="$*"
    body=$(jq -n --arg id "$plugin_id" --arg t "$title" --arg b "$text" --arg cmd "$command_id" --arg tag "$tag" --arg pct "$progress" '
      {pluginId: $id, title: $t, body: $b}
      + (if $cmd != "" then {command:$cmd} else {} end)
      + (if $tag != "" then {tag:$tag} else {} end)
      + (if $pct != "" then {progress:($pct|tonumber)} else {} end)')
    out=$(request POST /api/plugins/notice "$body")
    fail_on_error "$out"
    echo "notification sent"
    ;;
  comments)
    [ $# -eq 1 ] || { usage; exit 2; }
    out=$(request GET "/api/plugins/market/$(urlencode "$1")/comments")
    fail_on_error "$out"
    # createdAt is epoch milliseconds (D1 writes Date.now()); jq's todate
    # expects seconds, so a raw todate printed years like 58765.
    printf '%s' "$out" | jq -r '.comments[]? | "\((.createdAt / 1000 | floor) | todate) \(.author): \(.body)"'
    ;;
  comment)
    [ $# -ge 2 ] || { usage; exit 2; }
    id="$1"
    shift
    text="$*"
    body=$(jq -n --arg b "$text" '{body: $b}')
    out=$(request POST "/api/plugins/market/$(urlencode "$id")/comments" "$body")
    fail_on_error "$out"
    echo "comment posted"
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    echo "unknown command: $cmd" >&2
    usage
    exit 2
    ;;
esac
