#!/usr/bin/env bash
# Offline OpenCode startup. Compare whole builds with distinct OPENCODE_IMAGE
# tags. A script argument isolates entrypoint changes on the selected image.
set -euo pipefail
entry=/opt/open-bot/entrypoint.sh
mount=()
if [[ $# -gt 0 ]]; then
  [[ -f $1 ]]
  mount=(-v "$(realpath "$1"):$entry:ro")
fi
image=${OPENCODE_IMAGE:-open-bot-opencode:local}
digest=$(docker image inspect --format '{{.Id}}' "$image")
printf 'image=%s id=%s entrypoint=%s\n' "$image" "$digest" "${1:-bundled}"
now() { date +%s%3N; }
start=$(now)
id=$(docker create --pull never --network none --cpus 2 --memory 4g \
  -v /usr/local -v /home/agent "${mount[@]}" \
  -e OPENCODE_SERVER_PASSWORD=bench -e OPENVIKING_URL=http://127.0.0.1:1933 \
  -e OPENVIKING_API_KEY=bench --entrypoint /bin/sh "$digest" "$entry")
trap 'docker rm -fv "$id" >/dev/null' EXIT
printf 'create=%dms\n' "$(($(now)-start))"
for phase in fresh restart; do
  docker start "$id" >/dev/null
  docker exec "$id" timeout 300 sh -ec '
    until curl -fs -m 2 -u opencode:bench http://127.0.0.1:4096/global/health >/dev/null; do sleep .1; done
  '
  health=$(now)
  docker exec "$id" curl -fsS -m 120 -u opencode:bench -H 'Content-Type: application/json' \
    -d '{}' http://127.0.0.1:4096/session | jq -e '.id | startswith("ses_")' >/dev/null
  printf '%s: health=%dms session=%dms\n' "$phase" "$((health-start))" "$(($(now)-start))"
  if [[ $phase == fresh ]]; then
    docker stop -t 5 "$id" >/dev/null
    start=$(now)
  fi
done
