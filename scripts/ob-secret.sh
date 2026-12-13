#!/bin/bash
set -euo pipefail
usage() {
  cat <<'HELP'
ob-secret request --session SESSION --operation OP [--target TARGET] [--source SLOT]
  vault.store               protected/github, protected/cloudflare or SLOT (save and link)
    For an application: --target quick-tool/TOOL/ALIAS --destination https://api.example.com/path
    --method GET|POST --expires-in SECONDS (60..2592000 from request, no query or fragment)
  quick-tool.use            --source quick-tool/TOOL/ALIAS (Bearer, no body, status only)
  vault.link | vault.revoke SLOT (link or unlink the matching protected token)
ob-secret vault             List protected slot metadata. Use --source SLOT for a linked operation:
  github.repo.check         OWNER/REPO
  cloudflare.token.verify   (no target)
  cloudflare.pages.retry    ACCOUNT_ID/PROJECT/DEPLOYMENT_ID (redeploys)
ob-secret list SESSION | status REQUEST_ID | cancel REQUEST_ID
Never pass credentials. End your turn after requesting; approval runs the
operation once and the chat resumes with a status only.
HELP
  exit "$1"
}
base="${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}/api/secrets/requests"
case ${1:-} in
  --help|-h) usage 0 ;;
  vault) set -- "${base%/requests}/vault" ;;
  request)
    shift
    session='' operation='' target='' source=''
    destination='' method='' expiry=''
    while (( $# )); do
      (( $# >= 2 )) || usage 2
      case $1 in
        --session) session=$2 ;;
        --operation) operation=$2 ;;
        --target) target=$2 ;;
        --source) source=$2 ;;
        --destination) destination=$2 ;;
        --method) method=$2 ;;
        --expires-in) expiry=$2 ;;
        *) usage 2 ;;
      esac
      shift 2
    done
    [[ -n $session && -n $operation ]] || usage 2
    if [[ -n $destination$method$expiry ]]; then
      [[ $operation == vault.store && -n $destination && $method =~ ^(GET|POST)$ && $expiry =~ ^[0-9]{1,7}$ ]] || usage 2
    fi
    body=$(jq -cn --arg sessionId "$session" --arg operation "$operation" --arg target "$target" --arg source "$source" \
      --arg destination "$destination" --arg method "$method" --arg expiry "$expiry" \
      '{sessionId:$sessionId,operation:$operation,target:$target,source:$source} + (if $expiry == "" then {} else {destination:$destination,method:$method,expiresIn:($expiry|tonumber)} end)')
    set -- -H 'Content-Type: application/json' --data "$body" "$base" ;;
  status|cancel)
    [[ $# == 2 && $2 =~ ^sr_[a-f0-9-]+$ ]] || usage 2
    method=GET
    if [[ $1 == cancel ]]; then method=DELETE; fi
    set -- -X "$method" "$base/$2" ;;
  list)
    [[ $# == 2 && $2 =~ ^ses_[a-zA-Z0-9_-]+$ ]] || usage 2
    set -- "$base?sessionId=$2" ;;
  *) usage 2 ;;
esac
curl -q -sS --fail-with-body --max-time 30 -H "Authorization: Bearer ${OPEN_BOT_LLM_TOKEN:?}" "$@"
