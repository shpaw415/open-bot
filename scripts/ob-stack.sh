#!/usr/bin/env bash
# ob-stack — create, validate, publish, and install OpenBot plugin stacks
# (curated packs of published Marketplace plugins with workflow guided tours).
set -euo pipefail

BASE="${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}"
TOKEN="${OPEN_BOT_LLM_TOKEN:?OPEN_BOT_LLM_TOKEN is not set}"

TMP_DIR=""
cleanup_tmps() {
  if [ -n "${TMP_DIR:-}" ]; then
    rm -rf "$TMP_DIR" || true
  fi
}
trap cleanup_tmps EXIT

# Allocates a temp file inside a single per-invocation directory without using a
# subshell, assigning its path to the caller's variable name.
make_tmp() {
  local out_var="$1"
  if [ -z "$TMP_DIR" ]; then
    TMP_DIR=$(mktemp -d)
  fi
  local f
  f=$(mktemp "$TMP_DIR/payload.XXXXXX")
  printf -v "$out_var" '%s' "$f"
}

usage() {
  cat >&2 <<'EOF'
Usage:
  ob-stack list                               list saved and installed stacks with drift status
  ob-stack info ID                            inspect one saved/installed stack
  ob-stack guide ID [--source market|local]   print the stack's Markdown workflow guide
  ob-stack search [QUERY] [--tour] [--category CAT] [--plugin ID] [--sort popular|new|name] [--limit N]
                                              search Marketplace stacks
  ob-stack market-info ID [--version X]       inspect one Marketplace stack and its member plugins
  ob-stack tour-targets PLUGIN [PLUGIN...]    list app pages and declared tourTargets across plugins
  ob-stack validate [--offline] FILE|-        validate stack manifest, non-secret defaults, and tours
  ob-stack create FILE|-                      save a new stack definition
  ob-stack update ID FILE|-                   update a saved stack definition
  ob-stack delete ID                          delete a saved stack definition
  ob-stack export ID                          print portable open-bot.stack.json
  ob-stack import FILE|-                      import a portable stack JSON
  ob-stack publish ID [--notes TEXT]          publish a saved stack to the Marketplace
  ob-stack preview ID|FILE [--source market|local|installed] [--version X]
                                              resolve member plugins, aggregated permissions, and stackReviewDigest
  ob-stack install ID|FILE --digest SHA256 [--source market|local|installed] [--version X] [--exclude a,b] [--yes]
                                              install a reviewed stack (always run preview first; unreviewed plugins
                                              cannot be installed by agents and require Dashboard confirmation)
  ob-stack install-status OPERATION           inspect a saved stack install receipt
  ob-stack remove ID [--with-plugins]         remove an installed stack (optional: uninstall unique stack plugins)
EOF
}

need_arg() {
  local val="${1:-}" label="${2:-argument}"
  if [ -z "$val" ]; then
    echo "ob-stack: missing $label" >&2
    usage
    exit 2
  fi
}

pretty_json() {
  local raw
  raw=$(cat)
  if printf '%s' "$raw" | jq '.' 2>/dev/null; then
    return 0
  fi
  printf '%s\n' "$raw"
}

# Streams request body via stdin (`--data-binary @-`) to avoid Linux MAX_ARG_STRLEN (E2BIG)
# on large valid manifests up to 128 KiB. Callers stage validated payloads to a temp file
# first so local validation failures exit 2 without making any HTTP request.
req() {
  local method="$1" path="$2" timeout="${3:-120}" has_body="${4:-0}"
  local out rc=0
  if [ "$has_body" = "1" ]; then
    out=$(curl --connect-timeout 5 --max-time "$timeout" --fail-with-body -sS \
      -X "$method" \
      -H "Authorization: Bearer $TOKEN" \
      -H "Content-Type: application/json" \
      --data-binary @- \
      "$BASE$path") || rc=$?
  else
    out=$(curl --connect-timeout 5 --max-time "$timeout" --fail-with-body -sS \
      -X "$method" \
      -H "Authorization: Bearer $TOKEN" \
      "$BASE$path") || rc=$?
  fi
  if [ "$rc" -ne 0 ]; then
    if [ -n "$out" ]; then
      printf '%s\n' "$out" >&2
    fi
    return "$rc"
  fi
  printf '%s' "$out" | pretty_json
}

# Validates JSON object from FILE or stdin and writes it to DEST synchronously.
write_json_arg() {
  local src="${1:-}" dest="$2"
  if [ -z "$src" ]; then
    echo "ob-stack: expected FILE or - (stdin)" >&2
    exit 2
  fi
  if [ "$src" = "-" ]; then
    cat >"$dest"
    if ! jq -e 'type == "object"' "$dest" >/dev/null 2>&1; then
      echo "ob-stack: invalid JSON object" >&2
      exit 2
    fi
  else
    if [ ! -r "$src" ]; then
      echo "ob-stack: cannot read file: $src" >&2
      exit 2
    fi
    if ! jq -e 'type == "object"' "$src" >/dev/null 2>&1; then
      echo "ob-stack: invalid JSON object in $src" >&2
      exit 2
    fi
    cp -- "$src" "$dest"
  fi
}

uri_encode() {
  jq -rn --arg v "$1" '$v|@uri'
}

looks_like_path() {
  case "$1" in
    /*|./*|../*|*.json) return 0 ;;
    *) return 1 ;;
  esac
}

# Stages target payload JSON into DEST synchronously before any network call.
write_target_payload() {
  local target="$1" source="${2:-}" version="${3:-}" dest="$4"
  if [ "$target" = "-" ] || [ -f "$target" ]; then
    local raw_tmp
    make_tmp raw_tmp
    write_json_arg "$target" "$raw_tmp"
    jq -c '{manifest: .}' "$raw_tmp" >"$dest"
  elif looks_like_path "$target"; then
    echo "ob-stack: file not found: $target" >&2
    exit 2
  else
    jq -cn --arg id "$target" --arg src "$source" --arg ver "$version" '
      {stackId: $id}
      + (if $src != "" then {source: $src} else {} end)
      + (if $ver != "" then {version: $ver} else {} end)
    ' >"$dest"
  fi
}

cmd="${1:-}"
[ -n "$cmd" ] || { usage; exit 2; }
shift

case "$cmd" in
  list)
    req GET "/api/plugin-stacks"
    ;;
  info)
    id="${1:-}"; need_arg "$id" "stack ID"
    req GET "/api/plugin-stacks/$(uri_encode "$id")"
    ;;
  guide)
    id="${1:-}"; need_arg "$id" "stack ID"
    shift
    source=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --source) source="${2:-}"; need_arg "$source" "source"; shift 2 ;;
        *) echo "ob-stack guide: unknown option $1" >&2; exit 2 ;;
      esac
    done
    if [ "$source" = "market" ] || [ "$source" = "marketplace" ]; then
      req GET "/api/plugin-stacks/market/$(uri_encode "$id")" | jq -r '.manifest.workflowGuide // ""'
    else
      req GET "/api/plugin-stacks/$(uri_encode "$id")" | jq -r '(.authored.manifest.workflowGuide // .installed.manifest.workflowGuide // "")'
    fi
    ;;
  search)
    q=""
    has_tour=""
    category=""
    plugin=""
    sort=""
    limit=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --tour) has_tour="1"; shift ;;
        --category) category="${2:-}"; need_arg "$category" "category"; shift 2 ;;
        --plugin) plugin="${2:-}"; need_arg "$plugin" "plugin ID"; shift 2 ;;
        --sort) sort="${2:-}"; need_arg "$sort" "sort"; shift 2 ;;
        --limit) limit="${2:-}"; need_arg "$limit" "limit"; shift 2 ;;
        -*) echo "ob-stack search: unknown option $1" >&2; exit 2 ;;
        *) q="${q:+$q }$1"; shift ;;
      esac
    done
    qs=""
    [ -n "$q" ] && qs="q=$(uri_encode "$q")"
    [ -n "$has_tour" ] && qs="${qs:+$qs&}hasTour=1"
    [ -n "$category" ] && qs="${qs:+$qs&}category=$(uri_encode "$category")"
    [ -n "$plugin" ] && qs="${qs:+$qs&}pluginId=$(uri_encode "$plugin")"
    [ -n "$sort" ] && qs="${qs:+$qs&}sort=$(uri_encode "$sort")"
    [ -n "$limit" ] && qs="${qs:+$qs&}limit=$(uri_encode "$limit")"
    req GET "/api/plugin-stacks/market${qs:+?$qs}"
    ;;
  market-info)
    id="${1:-}"; need_arg "$id" "stack ID"
    shift
    version=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --version) version="${2:-}"; need_arg "$version" "version"; shift 2 ;;
        *) echo "ob-stack market-info: unknown option $1" >&2; exit 2 ;;
      esac
    done
    qs=""
    [ -n "$version" ] && qs="?version=$(uri_encode "$version")"
    req GET "/api/plugin-stacks/market/$(uri_encode "$id")${qs}"
    ;;
  tour-targets)
    if [ $# -lt 1 ]; then
      echo "ob-stack tour-targets: supply at least one plugin ID" >&2
      exit 2
    fi
    joined=$(IFS=,; printf '%s' "$*")
    req GET "/api/plugin-stacks/tour-targets?plugins=$(uri_encode "$joined")"
    ;;
  validate)
    src=""
    offline="false"
    while [ $# -gt 0 ]; do
      case "$1" in
        --offline) offline="true"; shift ;;
        -) [ -z "$src" ] && src="-" || { echo "ob-stack validate: unexpected argument $1" >&2; exit 2; }; shift ;;
        -*) echo "ob-stack validate: unknown option $1" >&2; exit 2 ;;
        *) [ -z "$src" ] && src="$1" || { echo "ob-stack validate: unexpected argument $1" >&2; exit 2; }; shift ;;
      esac
    done
    need_arg "$src" "FILE or -"
    make_tmp raw_tmp
    make_tmp payload_tmp
    write_json_arg "$src" "$raw_tmp"
    jq -c --argjson off "$offline" '{manifest: ., offline: $off}' "$raw_tmp" >"$payload_tmp"
    req POST "/api/plugin-stacks/validate" 120 1 <"$payload_tmp"
    ;;
  create)
    src="${1:-}"; need_arg "$src" "FILE or -"
    make_tmp raw_tmp
    make_tmp payload_tmp
    write_json_arg "$src" "$raw_tmp"
    jq -c '{manifest: .}' "$raw_tmp" >"$payload_tmp"
    req POST "/api/plugin-stacks" 120 1 <"$payload_tmp"
    ;;
  update)
    id="${1:-}"; need_arg "$id" "stack ID"
    src="${2:-}"; need_arg "$src" "FILE or -"
    make_tmp raw_tmp
    make_tmp payload_tmp
    write_json_arg "$src" "$raw_tmp"
    jq -c '{manifest: .}' "$raw_tmp" >"$payload_tmp"
    req PUT "/api/plugin-stacks/$(uri_encode "$id")" 120 1 <"$payload_tmp"
    ;;
  delete)
    id="${1:-}"; need_arg "$id" "stack ID"
    req DELETE "/api/plugin-stacks/$(uri_encode "$id")"
    ;;
  export)
    id="${1:-}"; need_arg "$id" "stack ID"
    req GET "/api/plugin-stacks/$(uri_encode "$id")/export"
    ;;
  import)
    src="${1:-}"; need_arg "$src" "FILE or -"
    make_tmp raw_tmp
    make_tmp payload_tmp
    write_json_arg "$src" "$raw_tmp"
    jq -c '{manifest: .}' "$raw_tmp" >"$payload_tmp"
    req POST "/api/plugin-stacks/import" 120 1 <"$payload_tmp"
    ;;
  publish)
    id="${1:-}"; need_arg "$id" "stack ID"
    shift
    notes=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --notes) notes="${2:-}"; need_arg "$notes" "notes"; shift 2 ;;
        *) echo "ob-stack publish: unknown option $1" >&2; exit 2 ;;
      esac
    done
    make_tmp payload_tmp
    if [ -n "$notes" ]; then
      jq -cn --arg n "$notes" '{notes: $n}' >"$payload_tmp"
    else
      printf '{}' >"$payload_tmp"
    fi
    req POST "/api/plugin-stacks/$(uri_encode "$id")/publish" 120 1 <"$payload_tmp"
    ;;
  preview)
    target="${1:-}"; need_arg "$target" "ID or FILE"
    shift
    source=""
    version=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --source) source="${2:-}"; need_arg "$source" "source"; shift 2 ;;
        --version) version="${2:-}"; need_arg "$version" "version"; shift 2 ;;
        *) echo "ob-stack preview: unknown option $1" >&2; exit 2 ;;
      esac
    done
    make_tmp payload_tmp
    write_target_payload "$target" "$source" "$version" "$payload_tmp"
    req POST "/api/plugin-stacks/preview" 120 1 <"$payload_tmp"
    ;;
  install)
    target="${1:-}"; need_arg "$target" "ID or FILE"
    shift
    source=""
    version=""
    digest=""
    exclude=""
    confirm="false"
    while [ $# -gt 0 ]; do
      case "$1" in
        --source) source="${2:-}"; need_arg "$source" "source"; shift 2 ;;
        --version) version="${2:-}"; need_arg "$version" "version"; shift 2 ;;
        --digest) digest="${2:-}"; need_arg "$digest" "SHA256 digest"; shift 2 ;;
        --exclude) exclude="${2:-}"; need_arg "$exclude" "exclude list"; shift 2 ;;
        --yes) confirm="true"; shift ;;
        *) echo "ob-stack install: unknown option $1" >&2; exit 2 ;;
      esac
    done
    if [ -z "$digest" ]; then
      echo "ob-stack install: --digest SHA256 is required (run 'ob-stack preview' first and confirm permissions with the user)" >&2
      exit 2
    fi
    make_tmp base_tmp
    make_tmp payload_tmp
    write_target_payload "$target" "$source" "$version" "$base_tmp"
    op_id=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
    echo "ob-stack: install receipt $op_id — inspect: ob-stack install-status $op_id" >&2
    exclude_json="[]"
    if [ -n "$exclude" ]; then
      exclude_json=$(jq -cn --arg s "$exclude" '$s | split(",") | map(gsub("^\\s+|\\s+$";"")) | map(select(length>0))')
    fi
    jq -c \
      --arg op "$op_id" \
      --arg d "$digest" \
      --argjson c "$confirm" \
      --argjson ex "$exclude_json" \
      '. + {operationId: $op, stackReviewDigest: $d, confirm: $c, excludePlugins: $ex}' \
      "$base_tmp" >"$payload_tmp"
    req POST "/api/plugin-stacks/install" 300 1 <"$payload_tmp"
    ;;
  install-status)
    op="${1:-}"; need_arg "$op" "operation ID"
    req GET "/api/plugin-stacks/install-status/$(uri_encode "$op")"
    ;;
  remove)
    id="${1:-}"; need_arg "$id" "stack ID"
    shift
    with_plugins="false"
    while [ $# -gt 0 ]; do
      case "$1" in
        --with-plugins) with_plugins="true"; shift ;;
        *) echo "ob-stack remove: unknown option $1" >&2; exit 2 ;;
      esac
    done
    make_tmp payload_tmp
    jq -cn --argjson r "$with_plugins" '{removePlugins: $r}' >"$payload_tmp"
    req POST "/api/plugin-stacks/$(uri_encode "$id")/uninstall" 120 1 <"$payload_tmp"
    ;;
  *)
    usage
    exit 2
    ;;
esac
