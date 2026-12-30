#!/bin/bash
set -euo pipefail
OB_SECRET_CLI_CAPABILITIES="custom-slots,endpoints,plugin-store,plugin-key-site,provider-store,fetch,list-vault,capabilities,github-git"
REQUEST_FLAGS="--session --operation --target --source --destination --method --expires-in --auth-header --query --endpoint --json --account --base-url --key-site"
FETCH_FLAGS="--endpoint --query --json"
usage() {
  cat <<'HELP'
ob-secret capabilities
  Print this desktop CLI's supported commands, flags, and capabilities as JSON.
ob-secret providers         List available provider targets and key status (no secrets)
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
  voice.test                 Use ob-config test stt|tts instead
  voice.language             Use ob-config set-language instead
  voice.speaker              Use ob-config set-voice instead
  voice.select               Use ob-config set-model stt|tts instead
  provider.store             --target voice/PROVIDER_ID or keys/SLUG
    Use an exact target from ob-secret providers (e.g. voice/groq-stt,
    voice/openai-tts, keys/anthropic). Only the dashboard accepts credentials.
    Voice changes just that speech service. API Keys are desktop-readable.
  plugin.store               --target plugin/PLUGIN_ID --source SLUG|config/KEY
    SLUG is one of the plugin's manifest vaultCreate keys; config/KEY is one of
    its secret-typed settings. Optional --account A and --base-url URL ride a
    vault slug (never a config key). Approval saves the token straight into the
    plugin's own configuration without showing it to the agent.
    For hands-free plugin setup only, add --key-site HTTPS_ORIGIN to offer
    one-time approval for a missing API key in shared Chrome (less secure).
    No account or base URL overrides. Never use for sign-in or other secrets.
ob-secret plugin-save SESSION REQUEST_ID
  After browser-approved only. Read one JSON object {origin,key} from stdin
  and save it once to the approved plugin. Never put the key in arguments.
ob-secret fetch SLOT [--endpoint 'GET https://api.example.com/items'] [--query name=value ... | --json JSON]
  Only for api/SERVICE/ALIAS or quick-tool/SERVICE/ALIAS with owner-enabled automation.
  Use exact approved parameter names (GET query or flat POST JSON scalars).
  Returns {status,data} immediately. A use is spent before dispatch; never replay.
ob-secret git grants [--repo OWNER/REPO] [--mode read|push]
ob-secret git clone|ls-remote [--grant ID] <OWNER/REPO|GITHUB_URL> [args...]
ob-secret git fetch|pull|push [--grant ID] [-C DIR] [remote] [refspec...]
  Run git against GitHub through the control-plane Smart-HTTP proxy using an
  approved github.git.read or github.git.push grant or owner lease. The raw
  GitHub token never enters the desktop or .git/config.
ob-secret list | vault      List protected slot metadata. Use --source SLOT for a linked operation:
  github.repo.check         OWNER/REPO
  github.git.read           OWNER/REPO (--source api/github/GITHUB_TOKEN; clone/fetch/pull/ls-remote)
  github.git.push           OWNER/REPO (--source api/github/GITHUB_TOKEN; push)
  cloudflare.token.verify   (no target)
  cloudflare.pages.retry    ACCOUNT_ID/PROJECT/DEPLOYMENT_ID (redeploys)
ob-secret list SESSION | status REQUEST_ID | cancel REQUEST_ID
Never pass credentials in arguments. End your turn after requesting; approval runs the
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
  printf 'ob-secret: unknown command %q (supported: capabilities, providers, vault, list, fetch, git, request, plugin-save, status, cancel)\n' "$cmd" >&2
  printf 'ob-secret: if a documented subcommand is missing, this desktop CLI may be stale — refresh the desktop image (`bun run images && bun run update`). Do not hand-roll curl to /api/secrets/*.\n' >&2
  usage 2
}
parse_github_repo() {
  local raw="$1" stripped=""
  case "$raw" in
    https://github.com/*) stripped="${raw#https://github.com/}" ;;
    git@github.com:*) stripped="${raw#git@github.com:}" ;;
    ssh://git@github.com/*) stripped="${raw#ssh://git@github.com/}" ;;
    *://* | *:*) return 1 ;;
    *) stripped="$raw" ;;
  esac
  stripped="${stripped%/}"
  if [[ "${stripped,,}" == *.git ]]; then
    stripped="${stripped%????}"
  fi
  [[ "$stripped" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,37}[A-Za-z0-9])?/[A-Za-z0-9._-]{1,100}$ ]] || return 1
  local repo_part="${stripped#*/}"
  [[ "$repo_part" != "." && "$repo_part" != ".." && "$repo_part" != *".."* && "${repo_part,,}" != *.git ]] || return 1
  printf '%s' "$stripped"
}
control_url="${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}"
control_url="${control_url%/}"
base="${control_url}/api/secrets/requests"
secrets_base="${base%/requests}"
case ${1:-} in
  --help|-h) usage 0 ;;
  capabilities)
    [[ $# == 1 ]] || usage 2
    jq -cn \
      --arg caps "$OB_SECRET_CLI_CAPABILITIES" \
      '{
        cli: "ob-secret",
        capabilities: ($caps | split(",")),
        commands: ["capabilities","providers","vault","list","fetch","git","request","plugin-save","status","cancel"],
        requestFlags: ["--session","--operation","--target","--source","--destination","--method","--expires-in","--auth-header","--query","--endpoint","--json","--account","--base-url","--key-site"],
        fetchFlags: ["--endpoint","--query","--json"],
        gitCommands: ["grants","clone","fetch","pull","push","ls-remote"],
        operations: ["vault.store","vault.link","vault.revoke","api.request","quick-tool.use","chat.select","chat.default","voice.select","voice.speaker","voice.language","voice.test","provider.store","plugin.store","github.repo.check","github.git.read","github.git.push","cloudflare.token.verify","cloudflare.pages.retry"]
      }'
    exit 0 ;;
  git)
    shift
    [[ $# -ge 1 ]] || usage 2
    subcmd="$1"
    shift
    case "$subcmd" in
      grants)
        repo_filter='' mode_filter=''
        while (( $# )); do
          case "$1" in
            --repo)
              (( $# >= 2 )) || usage 2
              repo_filter=$(parse_github_repo "$2") || { echo "ob-secret git: invalid GitHub repo: $2" >&2; exit 2; }
              shift 2 ;;
            --mode)
              (( $# >= 2 )) || usage 2
              [[ "$2" == "read" || "$2" == "push" ]] || { echo "ob-secret git: invalid mode: $2 (expected read or push)" >&2; exit 2; }
              mode_filter="$2"
              shift 2 ;;
            *) bad_flag "git grants" "$1" "--repo --mode" ;;
          esac
        done
        qs=''
        if [[ -n "$repo_filter" ]]; then qs="repo=${repo_filter}"; fi
        if [[ -n "$mode_filter" ]]; then qs="${qs:+${qs}&}mode=${mode_filter}"; fi
        set -- "${secrets_base}/git/grants${qs:+?${qs}}" ;;
      clone|fetch|pull|push|ls-remote)
        grant_id='' git_dir=''
        git_args=()
        end_opts=0
        while (( $# )); do
          if (( !end_opts )); then
            case "$1" in
              --grant)
                (( $# >= 2 && ${#2} > 0 )) || usage 2
                [[ "$2" =~ ^gt_[a-f0-9-]+$ ]] || { echo "ob-secret git: invalid grant id: $2" >&2; exit 2; }
                grant_id="$2"
                shift 2
                continue ;;
              --grant=*)
                val="${1#--grant=}"
                [[ "$val" =~ ^gt_[a-f0-9-]+$ ]] || { echo "ob-secret git: invalid grant id: $val" >&2; exit 2; }
                grant_id="$val"
                shift
                continue ;;
              -C)
                [[ "$subcmd" == "fetch" || "$subcmd" == "pull" || "$subcmd" == "push" ]] || usage 2
                (( $# >= 2 && ${#2} > 0 )) || usage 2
                git_dir="$2"
                shift 2
                continue ;;
              -C?*)
                [[ "$subcmd" == "fetch" || "$subcmd" == "pull" || "$subcmd" == "push" ]] || usage 2
                git_dir="${1#-C}"
                shift
                continue ;;
              -c*|--config|--config=*|--config-env|--config-env=*|--repo|--repo=*|--upload-pack|--upload-pack=*|--receive-pack|--receive-pack=*|--exec|--exec=*|--all|--multiple|--recurse-submodules|--recurse-submodules=*)
                echo "ob-secret git: flag $1 is not permitted through the vault proxy" >&2
                exit 2 ;;
              -u|-u*)
                if [[ "$subcmd" == "clone" ]]; then
                  echo "ob-secret git: flag $1 is not permitted through the vault proxy" >&2
                  exit 2
                fi ;;
              --)
                end_opts=1
                git_args+=("$1")
                shift
                continue ;;
            esac
          fi
          git_args+=("$1")
          shift
        done

        mode=read
        if [[ "$subcmd" == "push" ]]; then mode=push; fi
        repo='' remote_url=''

        if [[ "$subcmd" == "clone" || "$subcmd" == "ls-remote" ]]; then
          pos_idx=-1
          skip_next=0
          for (( i=0; i<${#git_args[@]}; i++ )); do
            arg="${git_args[$i]}"
            if (( skip_next )); then skip_next=0; continue; fi
            if [[ "$arg" == "--" ]]; then
              if (( i + 1 < ${#git_args[@]} )); then pos_idx=$((i + 1)); fi
              break
            fi
            case "$arg" in
              -b|--branch|-o|--origin|--depth|--filter|--shallow-since|--shallow-exclude|--reference|--reference-if-able|-j|--jobs|--separate-git-dir|--template|--server-option|--sort)
                skip_next=1 ;;
              -*) ;;
              *)
                pos_idx=$i
                break ;;
            esac
          done
          if (( pos_idx < 0 )); then
            echo "ob-secret git $subcmd: missing repository argument" >&2
            usage 2
          fi
          raw_repo="${git_args[$pos_idx]}"
          repo=$(parse_github_repo "$raw_repo") || {
            echo "ob-secret git $subcmd: '$raw_repo' is not a valid GitHub repository (expected OWNER/REPO or github.com URL)" >&2
            exit 2
          }
          git_args[$pos_idx]="https://github.com/${repo}.git"
        else
          # fetch / pull / push: inspect first non-flag arg for a direct GitHub URL or remote name
          remote_name=''
          pos_idx=-1
          skip_next=0
          for (( i=0; i<${#git_args[@]}; i++ )); do
            arg="${git_args[$i]}"
            if (( skip_next )); then skip_next=0; continue; fi
            if [[ "$arg" == "--" ]]; then
              if (( i + 1 < ${#git_args[@]} )); then pos_idx=$((i + 1)); fi
              break
            fi
            case "$arg" in
              --depth|--deepen|--shallow-since|--shallow-exclude|--negotiation-tip|--refmap|--server-option|-j|--jobs|-o|--push-option|-s|--strategy|-X|--strategy-option|--filter|--recurse-submodules-default|--submodule-prefix|--cleanup)
                skip_next=1 ;;
              -*) ;;
              *)
                pos_idx=$i
                break ;;
            esac
          done
          if (( pos_idx >= 0 )); then
            candidate="${git_args[$pos_idx]}"
            if parsed=$(parse_github_repo "$candidate" 2>/dev/null) && [[ "$candidate" == */* || "$candidate" == *:* ]]; then
              repo="$parsed"
              remote_url="$candidate"
              git_args[$pos_idx]="https://github.com/${repo}.git"
            else
              remote_name="$candidate"
            fi
          fi
          if [[ -z "$repo" ]]; then
            git_base=(git)
            if [[ -n "$git_dir" ]]; then git_base+=(-C "$git_dir"); fi
            if [[ -z "$remote_name" ]]; then
              cur_branch=$("${git_base[@]}" symbolic-ref --short HEAD 2>/dev/null || true)
              if [[ "$subcmd" == "push" ]]; then
                if [[ -n "$cur_branch" ]]; then
                  remote_name=$("${git_base[@]}" config --get "branch.${cur_branch}.pushRemote" 2>/dev/null || true)
                fi
                if [[ -z "$remote_name" ]]; then
                  remote_name=$("${git_base[@]}" config --get remote.pushDefault 2>/dev/null || true)
                fi
              fi
              if [[ -z "$remote_name" && -n "$cur_branch" ]]; then
                remote_name=$("${git_base[@]}" config --get "branch.${cur_branch}.remote" 2>/dev/null || true)
              fi
              remote_name="${remote_name:-origin}"
            fi
            if [[ "$subcmd" == "push" ]]; then
              remote_url=$("${git_base[@]}" remote get-url --push "$remote_name" 2>/dev/null) || {
                echo "ob-secret git push: could not resolve git remote '$remote_name'" >&2
                exit 1
              }
            else
              remote_url=$("${git_base[@]}" remote get-url "$remote_name" 2>/dev/null) || {
                echo "ob-secret git $subcmd: could not resolve git remote '$remote_name'" >&2
                exit 1
              }
            fi
            repo=$(parse_github_repo "$remote_url") || {
              echo "ob-secret git $subcmd: remote '$remote_name' ($remote_url) is not a GitHub repository" >&2
              exit 2
            }
          fi
        fi

        # Look up grant metadata from control plane (verifying --grant or auto-selecting active lease/grant)
        grants_reply=$(curl -q -sS --max-time 15 --write-out '\n%{http_code}' \
          -H "Authorization: Bearer ${OPEN_BOT_LLM_TOKEN:?}" \
          -H "X-Open-Bot-Cli-Capabilities: ${OB_SECRET_CLI_CAPABILITIES}" \
          "${secrets_base}/git/grants?repo=${repo}&mode=${mode}") || {
          echo "ob-secret git: failed to query active git grants" >&2
          exit 1
        }
        grants_status=${grants_reply##*$'\n'}
        grants_body=${grants_reply%$'\n'*}
        if [[ "$grants_status" != 2[0-9][0-9] ]]; then
          printf 'ob-secret git: grant lookup HTTP %s: %s\n' "$grants_status" "$grants_body" >&2
          exit 1
        fi

        grant_kind=''
        if [[ -n "$grant_id" ]]; then
          grant_kind=$(printf '%s' "$grants_body" | jq -r --arg id "$grant_id" '.grants[] | select(.id == $id) | .kind' | head -n1)
          if [[ -z "$grant_kind" ]]; then
            printf 'ob-secret git: grant %s is not active for %s (%s).\n' "$grant_id" "$repo" "$mode" >&2
            printf 'Request owner approval:\n  ob-secret request --session SESSION --operation github.git.%s --source api/github/GITHUB_TOKEN --target %s\n' "$mode" "$repo" >&2
            exit 1
          fi
        else
          grant_id=$(printf '%s' "$grants_body" | jq -r '.grants[0].id // empty')
          grant_kind=$(printf '%s' "$grants_body" | jq -r '.grants[0].kind // empty')
          if [[ -z "$grant_id" ]]; then
            printf 'ob-secret git: no active git %s grant for %s.\n' "$mode" "$repo" >&2
            printf 'Request owner approval first:\n  ob-secret request --session SESSION --operation github.git.%s --source api/github/GITHUB_TOKEN --target %s\n' "$mode" "$repo" >&2
            exit 1
          fi
        fi

        burned=0
        burn_grant() {
          if (( !burned )) && [[ "$grant_kind" == "oneshot" && -n "$grant_id" ]]; then
            burned=1
            curl -q -sS --max-time 10 -X DELETE \
              -H "Authorization: Bearer ${OPEN_BOT_LLM_TOKEN:?}" \
              -H "X-Open-Bot-Cli-Capabilities: ${OB_SECRET_CLI_CAPABILITIES}" \
              "${secrets_base}/git/${grant_id}" >/dev/null 2>&1 || true
          fi
        }
        trap burn_grant EXIT
        trap 'burn_grant; exit 130' INT
        trap 'burn_grant; exit 143' TERM

        proxy_base="${secrets_base}/git/${grant_id}"
        proxy_repo_url="${proxy_base}/${repo}.git"
        git_cmd=(git)
        if [[ -n "$git_dir" ]]; then git_cmd+=(-C "$git_dir"); fi
        git_cmd+=("$subcmd" ${git_args[@]+"${git_args[@]}"})

        rc=0
        (
          unset GIT_CONFIG_PARAMETERS GIT_TRACE_CURL GIT_TRACE_CURL_NO_DATA GIT_CURL_VERBOSE
          export GIT_TERMINAL_PROMPT=0
          export GIT_CONFIG_KEY_0="url.${proxy_repo_url}.insteadOf"
          export GIT_CONFIG_VALUE_0="https://github.com/${repo}.git"
          export GIT_CONFIG_KEY_1="http.${proxy_base}/.extraHeader"
          export GIT_CONFIG_VALUE_1="Authorization: Bearer ${OPEN_BOT_LLM_TOKEN:?}"
          export GIT_CONFIG_KEY_2="http.${proxy_base}/.proxy"
          export GIT_CONFIG_VALUE_2=""
          export GIT_CONFIG_KEY_3="http.${proxy_base}/.followRedirects"
          export GIT_CONFIG_VALUE_3="false"
          export GIT_CONFIG_KEY_4="submodule.recurse"
          export GIT_CONFIG_VALUE_4="false"
          export GIT_CONFIG_KEY_5="core.fsmonitor"
          export GIT_CONFIG_VALUE_5="false"
          cfg_count=6
          if [[ -n "$remote_url" && "$remote_url" != "https://github.com/${repo}.git" ]]; then
            export "GIT_CONFIG_KEY_${cfg_count}=url.${proxy_repo_url}.insteadOf"
            export "GIT_CONFIG_VALUE_${cfg_count}=${remote_url}"
            cfg_count=$((cfg_count + 1))
          fi
          export GIT_CONFIG_COUNT="${cfg_count}"
          exec "${git_cmd[@]}"
        ) || rc=$?
        exit "$rc" ;;
      *)
        echo "ob-secret git: unknown subcommand '$subcmd' (supported: grants, clone, fetch, pull, push, ls-remote)" >&2
        usage 2 ;;
    esac ;;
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
  plugin-save)
    [[ $# == 3 && $2 =~ ^ses_[a-zA-Z0-9_-]+$ && $3 =~ ^sr_[a-f0-9-]+$ && ! -t 0 ]] || usage 2
    # Only the fixed result reaches stdout. Never put the secret in argv,
    # echo upstream input or print a server error body.
    if ! head -c 8193 | jq -Rcse --arg sessionId "$2" '
      if utf8bytelength > 8192 then error("too large") else fromjson end |
      if type == "object" and keys == ["key","origin"]
        and (.origin | type == "string") and (.key | type == "string" and length > 0 and length <= 4096)
      then . + {$sessionId} else error("invalid input") end' 2>/dev/null |
      curl -q -sf --max-time 45 -H "Authorization: Bearer ${OPEN_BOT_LLM_TOKEN:?}" \
        -H 'Content-Type: application/json' --data-binary @- "$base/$3/plugin-key" |
      jq -e '.status == "accepted"' >/dev/null 2>&1; then
      echo "Plugin key save unconfirmed. Check status before continuing. Do not replay." >&2
      exit 1
    fi
    echo "Plugin key saved. Verify the connection."
    exit 0 ;;
  request)
    shift
    session='' operation='' target='' source=''
    destination='' method='' expiry=''
    auth_header='' json='' query=()
    account='' base_url='' key_site=''
    endpoints=()
    while (( $# )); do
      case $1 in
        --session|--operation|--target|--source|--destination|--method|--expires-in|--auth-header|--query|--endpoint|--json|--account|--base-url|--key-site) ;;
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
        --key-site) [[ $2 =~ ^https://[a-z0-9.-]+$ ]] || usage 2; key_site=$2 ;;
        --account) [[ -n $2 ]] || usage 2; account=$2 ;;
        --base-url) [[ -n $2 ]] || usage 2; base_url=$2 ;;
        *) bad_flag request "$1" "$REQUEST_FLAGS" ;;
      esac
      shift 2
    done
    [[ -n $session && -n $operation ]] || usage 2
    if [[ -n $key_site ]]; then
      [[ $operation == plugin.store && -z $account$base_url ]] || usage 2
    fi
    if [[ $operation == provider.store ]]; then
      [[ $target =~ ^(voice/[a-z0-9-]+|keys/[a-z0-9-]+(/gatewayToken)?)$ ]] || usage 2
      [[ -z $source$destination$method$expiry$auth_header$json$account$base_url ]] || usage 2
      (( ${#endpoints[@]} == 0 && ${#query[@]} == 0 )) || usage 2
    fi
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
      --arg account "$account" --arg baseUrl "$base_url" --arg keySite "$key_site" --args \
      '{sessionId:$sessionId,operation:$operation,target:$target,source:$source}
       + (if $expiry == "" then {} else {expiresIn:($expiry|tonumber)} end)
       + (if $destination == "" then {} else {destination:$destination,method:$method} end)
       + (if ($routes|length)==0 then {} elif $operation=="vault.store" then {endpoints:$routes} else {endpoint:$routes[0]} end)
       + (if $authHeader == "" then {} else {authHeader:$authHeader} end)
       + (if $json == "" then {} else {json:$json} end)
       + (if $account == "" then {} else {account:$account} end)
       + (if $keySite == "" then {} else {keySite:$keySite} end)
       + (if $baseUrl == "" then {} else {baseUrl:$baseUrl} end)
       + (if ($ARGS.positional|length)>0 then {query:$ARGS.positional} else {} end)' -- "${query[@]}")
    set -- -H 'Content-Type: application/json' --data "$body" "$base" ;;
  providers)
    [[ $# == 1 ]] || usage 2
    set -- "$secrets_base/providers" ;;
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
