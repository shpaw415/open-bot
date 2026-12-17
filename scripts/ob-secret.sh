#!/bin/bash
set -euo pipefail
OB_SECRET_CLI_CAPABILITIES="custom-slots,endpoints,plugin-store,fetch,list-vault,capabilities"
REQUEST_FLAGS="--session --operation --target --source --destination --method --expires-in --auth-header --query --endpoint --json --account --base-url"
FETCH_FLAGS="--endpoint --query --json"
usage() {
  cat <<'HELP'
ob-secret capabilities
  Print this desktop CLI's supported commands, flags, and capabilities as JSON.
ob-secret request --session SESSION --operation OP [--target TARGET] [--source SLOT]
  vault.store               protected/github, protected/cloudflare or SLOT (save and link)
    For an API: --target api/SERVICE/ALIAS --destination https://api.example.com/path
    --method GET|POST --expires-in SECONDS (60..2592000 from request, no query or fragment)
    For multiple routes replace --destination and --method with up to 12 repeated
    --endpoint 'GET https://api.example.com/items' --endpoint 'POST https://api.example.com/orders'
    Optional --auth-header X-API-Key (header name only; defaults to Authorization: Bearer)
  api.request               --source api/SERVICE/ALIAS (status only)
    Select exactly one --endpoint 'METHOD URL' when the slot has several.
    GET: repeat --query 'name=value' (unencoded). POST: --json '{"count":2}'
    Query and JSON are public request data. Never put credentials in them.
  vault.link | vault.revoke SLOT (link or unlink the matching protected token)
  plugin.store               --target plugin/PLUGIN_ID --source SLUG|config/KEY
    SLUG is one of the plugin's manifest vaultCreate keys; config/KEY is one of
    its secret-typed settings. Optional --account A and --base-url URL ride a
    vault slug (never a config key). Approval saves the token straight into the
    plugin's own configuration; the agent never sees the value.
ob-secret fetch SLOT [--endpoint 'GET https://api.example.com/items'] [--query name=value ... | --json JSON]
  Only for api/SERVICE/ALIAS or quick-tool/SERVICE/ALIAS with owner-enabled automation.
  Use exact approved parameter names (GET query or flat POST JSON scalars).
  Returns {status,data} immediately. A use is spent before dispatch; never replay.
ob-secret list | vault      List protected slot metadata. Use --source SLOT for a linked operation:
  github.repo.check         OWNER/REPO
  cloudflare.token.verify   (no target)
  cloudflare.pages.retry    ACCOUNT_ID/PROJECT/DEPLOYMENT_ID (redeploys)
ob-secret list SESSION | status REQUEST_ID | cancel REQUEST_ID
Never pass credentials. End your turn after requesting; approval runs the
operation once and the chat resumes with a status only.
HELP
  exit "$1"
}
bad_flag() {
  local subcmd="$1" flag="$2" supported="$3"
  printf 'ob-secret: unknown flag %q for %s\n' "$flag" "$subcmd" >&2
  printf 'ob-secret: supported %s flags: %s\n' "$subcmd" "$supported" >&2
  printf 'ob-secret: if a documented flag is rejected, this desktop CLI may be stale — inspect `ob-secret capabilities` and refresh the desktop image (`bun run images && bun run update`). Do not hand-roll curl to /api/secrets/*.\n' >&2
  usage 2
}
bad_cmd() {
  local cmd="$1"
  printf 'ob-secret: unknown command %q (supported: capabilities, vault, list, fetch, request, status, cancel)\n' "$cmd" >&2
  printf 'ob-secret: if a documented subcommand is missing, this desktop CLI may be stale — refresh the desktop image (`bun run images && bun run update`). Do not hand-roll curl to /api/secrets/*.\n' >&2
  usage 2
}
base="${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}/api/secrets/requests"
case ${1:-} in
  --help|-h) usage 0 ;;
  capabilities)
    [[ $# == 1 ]] || usage 2
    jq -cn \
      --arg caps "$OB_SECRET_CLI_CAPABILITIES" \
      '{
        cli: "ob-secret",
        capabilities: ($caps | split(",")),
        commands: ["capabilities","vault","list","fetch","request","status","cancel"],
        requestFlags: ["--session","--operation","--target","--source","--destination","--method","--expires-in","--auth-header","--query","--endpoint","--json","--account","--base-url"],
        fetchFlags: ["--endpoint","--query","--json"],
        operations: ["vault.store","vault.link","vault.revoke","api.request","quick-tool.use","plugin.store","github.repo.check","cloudflare.token.verify","cloudflare.pages.retry"]
      }'
    exit 0 ;;
  vault) [[ $# == 1 ]] || usage 2; set -- "${base%/requests}/vault" ;;
  fetch)
    [[ $# -ge 2 && $2 =~ ^(api|quick-tool)/[^/]+/[^/]+$ ]] || usage 2
    source=$2 endpoint='' json='' query=()
    shift 2
    while (( $# )); do
      case $1 in
        --endpoint|--query|--json) ;;
        -*) bad_flag fetch "$1" "$FETCH_FLAGS" ;;
      esac
      [[ $# -ge 2 && -n $2 ]] || usage 2
      case $1 in
        --endpoint) [[ -z $endpoint ]] || usage 2; endpoint=$2 ;;
        --query) [[ -z $json && $2 == ?*=* && $2 != =* ]] || usage 2; query+=("$2") ;;
        --json) [[ -z $json && ${#query[@]} == 0 ]] || usage 2; json=$2 ;;
        *) bad_flag fetch "$1" "$FETCH_FLAGS" ;;
      esac
      shift 2
    done
    body=$(jq -cn --arg source "$source" --arg endpoint "$endpoint" --arg json "$json" --args '
      {source:$source}
      + (if $endpoint == "" then {} else {endpoint:$endpoint} end)
      + (if $json == "" then {} else {json:$json} end)
      + (if ($ARGS.positional|length)>0 then {query:$ARGS.positional} else {} end)' -- "${query[@]}")
    # Even a lost response may have spent the grant. Never redirect or retry.
    reply=$(curl -q -sS --max-time 30 --write-out '\n%{http_code}' \
      -H "Authorization: Bearer ${OPEN_BOT_LLM_TOKEN:?}" \
      -H "X-Open-Bot-Cli-Capabilities: ${OB_SECRET_CLI_CAPABILITIES}" \
      -H 'Content-Type: application/json' \
      --data "$body" "${base%/requests}/fetch") || {
      echo 'ob-secret: fetch outcome unknown; do not replay' >&2
      exit 1
    }
    status=${reply##*$'\n'}
    result=${reply%$'\n'*}
    if [[ $status != 2[0-9][0-9] ]]; then
      printf 'ob-secret: fetch HTTP %s: %s\n' "$status" "$result" >&2
      exit 1
    fi
    printf '%s\n' "$result"
    exit 0 ;;
  request)
    shift
    session='' operation='' target='' source=''
    destination='' method='' expiry=''
    auth_header='' json='' query=()
    account='' base_url=''
    endpoints=()
    while (( $# )); do
      case $1 in
        --session|--operation|--target|--source|--destination|--method|--expires-in|--auth-header|--query|--endpoint|--json|--account|--base-url) ;;
        *) bad_flag request "$1" "$REQUEST_FLAGS" ;;
      esac
      (( $# >= 2 )) || usage 2
      case $1 in
        --session) session=$2 ;;
        --operation) operation=$2 ;;
        --target) target=$2 ;;
        --source) source=$2 ;;
        --destination) destination=$2 ;;
        --method) method=$2 ;;
        --expires-in) expiry=$2 ;;
        --auth-header) [[ -n $2 ]] || usage 2; auth_header=$2 ;;
        --query) query+=("$2") ;;
        --endpoint) [[ -n $2 ]] || usage 2; endpoints+=("$2") ;;
        --json) [[ -n $2 ]] || usage 2; json=$2 ;;
        --account) [[ -n $2 ]] || usage 2; account=$2 ;;
        --base-url) [[ -n $2 ]] || usage 2; base_url=$2 ;;
        *) bad_flag request "$1" "$REQUEST_FLAGS" ;;
      esac
      shift 2
    done
    [[ -n $session && -n $operation ]] || usage 2
    if [[ $operation == plugin.store ]]; then
      [[ $target =~ ^plugin/[a-z0-9][a-z0-9-]{1,62}$ && -n $source ]] || usage 2
      [[ -z $destination$method$expiry$auth_header$json ]] || usage 2
      (( ${#endpoints[@]} == 0 && ${#query[@]} == 0 )) || usage 2
      [[ -z $account$base_url || $source != config/* ]] || usage 2
    fi
    if [[ -n $destination$method$expiry$auth_header ]]; then
      [[ $operation == vault.store && $expiry =~ ^[0-9]{1,7}$ ]] || usage 2
      if [[ -n $destination$method ]]; then
        [[ -n $destination && $method =~ ^(GET|POST)$ ]] || usage 2
      fi
    fi
    if (( ${#endpoints[@]} )); then
      [[ $operation == vault.store && -n $expiry || ( $operation == api.request || $operation == quick-tool.use ) && ${#endpoints[@]} == 1 ]] || usage 2
    fi
    routes=$(jq -cn --args '$ARGS.positional' -- "${endpoints[@]}")
    body=$(jq -cn --arg sessionId "$session" --arg operation "$operation" --arg target "$target" --arg source "$source" \
      --arg destination "$destination" --arg method "$method" --arg expiry "$expiry" \
      --arg authHeader "$auth_header" --arg json "$json" --argjson routes "$routes" \
      --arg account "$account" --arg baseUrl "$base_url" --args \
      '{sessionId:$sessionId,operation:$operation,target:$target,source:$source}
       + (if $expiry == "" then {} else {expiresIn:($expiry|tonumber)} end)
       + (if $destination == "" then {} else {destination:$destination,method:$method} end)
       + (if ($routes|length)==0 then {} elif $operation=="vault.store" then {endpoints:$routes} else {endpoint:$routes[0]} end)
       + (if $authHeader == "" then {} else {authHeader:$authHeader} end)
       + (if $json == "" then {} else {json:$json} end)
       + (if $account == "" then {} else {account:$account} end)
       + (if $baseUrl == "" then {} else {baseUrl:$baseUrl} end)
       + (if ($ARGS.positional|length)>0 then {query:$ARGS.positional} else {} end)' -- "${query[@]}")
    set -- -H 'Content-Type: application/json' --data "$body" "$base" ;;
  status|cancel)
    [[ $# == 2 && $2 =~ ^sr_[a-f0-9-]+$ ]] || usage 2
    method=GET
    if [[ $1 == cancel ]]; then method=DELETE; fi
    set -- -X "$method" "$base/$2" ;;
  list)
    if (( $# == 1 )); then
      set -- "${base%/requests}/vault"
    else
      [[ $# == 2 && $2 =~ ^ses_[a-zA-Z0-9_-]+$ ]] || usage 2
      set -- "$base?sessionId=$2"
    fi ;;
  '') usage 2 ;;
  *) bad_cmd "$1" ;;
esac
curl -q -sS --fail-with-body --max-time 30 \
  -H "Authorization: Bearer ${OPEN_BOT_LLM_TOKEN:?}" \
  -H "X-Open-Bot-Cli-Capabilities: ${OB_SECRET_CLI_CAPABILITIES}" \
  "$@"
