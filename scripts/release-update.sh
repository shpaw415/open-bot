#!/bin/bash
# Runs in a disposable sibling of the control plane. The Docker name is the lock.
set -euo pipefail
target=$1 digest=$2 deploy=$3 project=$4 previous=$5
[[ $target =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $digest =~ ^[0-9a-f]{64}$ ]]
status() {
  printf '{"target":"%s","step":%d,"state":"%s"}\n' "$target" "$step" "${1:-running}" >/data/update-status.tmp
  mv /data/update-status.{tmp,json}
}
step=1
trap 'status failed' ERR
status
cd "$(mktemp -d)"
compose=(docker compose -p "$project" -f "$deploy/compose.yml")
if [[ -f $deploy/.env ]]; then compose+=(--env-file "$deploy/.env"); fi
"${compose[@]}" config -q
curl --proto '=https' --proto-redir '=https' -fsSL --max-time 600 "https://github.com/shpaw415/open-bot/releases/download/v$target/open-bot.tar.gz" -o ../release.tar.gz
printf '%s  ../release.tar.gz\n' "$digest" | sha256sum -c -
tar -xzf ../release.tar.gz
test "$(bun -p 'require("./package.json").version')" = "$target"
step=2; status
timeout 3600 docker build -t "open-bot-control:$target" -f deploy/Dockerfile .
step=3; status
timeout 5400 bash scripts/build-images.sh
step=4; status
image="$project-open-bot"
activate() {
  docker tag "$1" "$image" && timeout 180 "${compose[@]}" up -d --no-build --force-recreate --wait --wait-timeout 120 open-bot
}
if ! activate "open-bot-control:$target" || ! test "$(docker exec open-bot bun -p 'require("./package.json").version')" = "$target"; then
  activate "$previous" || true
  status failed
  exit 1
fi
step=5; status
if ! timeout 2400 docker exec open-bot bun apps/control/src/recycle.ts; then
  status warning
  exit 1
fi
status done
