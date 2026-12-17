#!/bin/sh
set -eu
export HOME=/home/agent
mkdir -p /home/agent/workspace /home/agent/plugins-create /home/agent/.config/opencode/skills /home/agent/.local/bin /home/agent/.local/share/opencode /home/agent/.openviking /home/agent/.open-bot /home/agent/.bun/install/cache /tmp/.X11-unix /tmp/opencode /home/agent/.config/chromium /home/agent/.config/chromium-threads
# Per-thread screen claims and X sockets outlive a container restart (both
# sit on the writable layer) while none of their processes do. A claim left
# by the previous boot refused the display's next real owner on every ensure
# (#289); no Xvfb survives the restart, so every one of them is stale.
rm -rf /run/open-bot/screens
rm -f /tmp/.X11-unix/X[0-9]* /tmp/.X11-unix/.X[0-9]*-lock
if [ -d /opt/image-usr-local ]; then
  mkdir -p /usr/local
  # Docker already seeds new volumes. Check content even when size and
  # mtime match, but only rewrite changed files. Merge without deleting
  # desktop-installed tools. Use the image's rsync, not a volume override.
  /usr/bin/rsync -aHAX --checksum /opt/image-usr-local/ /usr/local/
  chmod 755 /usr/local/bin/ob-nav /usr/local/bin/ob-system1 /usr/local/bin/ob-vnc /usr/local/bin/ob-cron /usr/local/bin/ob-persona /usr/local/bin/ob-project /usr/local/bin/ob-media /usr/local/bin/ob-improve /usr/local/bin/ob-plugin /usr/local/bin/ob-preview /usr/local/bin/ob-chrome /usr/local/bin/ob-record /usr/local/bin/ob-page /usr/local/bin/ob-process /usr/local/bin/ob-viking 2>/dev/null || true
fi
# Muse: seed the launcher (+ image-built binary) into ~/.local/bin and
# point /usr/local/bin/muse at it. The launcher requires its own
# directory to be writable; root-owned /usr/local/bin made every run die
# with "installed binary is missing". Runs after the /usr/local restore
# above so the symlink wins over any stale regular file it restored.
/opt/open-bot/seed-muse.sh || true
if [ -e /opt/google/chrome/chrome-sandbox ]; then
  chown root:root /opt/google/chrome/chrome-sandbox
  chmod 4755 /opt/google/chrome/chrome-sandbox
fi
idfile=/home/agent/.open-bot/machine-id
if [ ! -s "$idfile" ]; then
  if [ -s /etc/machine-id ]; then
    cat /etc/machine-id >"$idfile"
  else
    tr -d '-' </proc/sys/kernel/random/uuid >"$idfile"
  fi
fi
cp "$idfile" /etc/machine-id
mkdir -p /var/lib/dbus
cp "$idfile" /var/lib/dbus/machine-id
cp /opt/open-bot/seed/AGENTS.md /home/agent/.config/opencode/AGENTS.md
for skill_dir in /opt/open-bot/seed/skills/*/; do
  skill=$(basename "$skill_dir")
  mkdir -p "/home/agent/.config/opencode/skills/$skill"
  cp -a "$skill_dir." "/home/agent/.config/opencode/skills/$skill/"
done
# Seed opencode plugins (tool contract guards): opencode auto-loads every
# file in ~/.config/opencode/plugins/ at server start, before any session.
mkdir -p /home/agent/.config/opencode/plugins
for plugin_file in /opt/open-bot/seed/plugins/*; do
  [ -f "$plugin_file" ] || continue
  cp "$plugin_file" "/home/agent/.config/opencode/plugins/$(basename "$plugin_file")"
done
# migration: the built-in blender feature moved to the marketplace plugin.
# Strip its leftovers from persistent volumes; the plugin re-adds its own.
rm -rf /home/agent/.config/opencode/skills/blender
# Retire only the two old seed instructions on persistent homes.
for old in refine shortcut; do
  old_file="/home/agent/.config/opencode/skills/$old/SKILL.md"
  if grep -qE '^A (refine skill is the whole finished job|shortcut is a named faster path)' "$old_file" 2>/dev/null; then
    mv "$old_file" "$old_file.retired"
  fi
done
rm -f /usr/local/bin/blender-team
cat >> /home/agent/.config/opencode/AGENTS.md <<'EOF'

Product defects, frictions, and missing capabilities: load the `improve` skill and run `ob-improve` when you hit a product bug, repeated friction, or a missing capability during real work. Features and frictions are first-class: file the whole improvement report, not only defects. Recovering yourself does not make it not a bug: file especially when ob-nav errors, repeats one decision, gives up, or falls back to ob-vnc more than once in the same job, and name what you attempted. Do not file user mistakes, secrets, one-offs, or a path the experience skill can cover. One sentence in the reply that it was filed is enough. Do not ask first. If `ob-improve` is missing, do not file.
EOF
if [ ! -f /home/agent/.config/opencode/opencode.json ]; then
  cp /opt/open-bot/seed/opencode.json /home/agent/.config/opencode/opencode.json
fi
prompt=$(jq -er '.agent.build.prompt' /opt/open-bot/seed/opencode.json)
# The build agent keeps a runaway guard (512 steps by default; the user can
# override it in Config → Chat, persisted to ~/.config/open-bot/agent-cap.json
# by apply-agent-cap.sh and read here so it survives every boot).
# build-unlimited is the same agent with no step cap — derived here so the
# prompt stays single-sourced; callers opt in per session (POST /session agent
# field, control plane maps steps:"unlimited" onto it).
step_cap=$(jq -r 'if (.stepCap | type) == "number" and (.stepCap | floor) == .stepCap and .stepCap >= 1 and .stepCap <= 100000 then .stepCap else 512 end' /home/agent/.config/open-bot/agent-cap.json 2>/dev/null || echo 512)
# The bash deny map lives only in seed/opencode.json. Port patterns are
# anchored to the host:port connection shape (":9224" … ":9231" — the managed
# screens' CDP ports) plus the chrome debugging flag, so hash or UUID text
# containing bare "922" no longer trips a rule (field 2026-11-07: the old
# "*922*" substring glob denied evidence SHA-256 hashes and council UUIDs in
# ob-thread post messages). opencode's glob matcher escapes "[" and "]"
# literally — character classes like ":922[0-9]" match nothing — so the ports
# are enumerated exactly with "*" only.
jq --arg prompt "$prompt" --argjson step_cap "$step_cap" --slurpfile seed /opt/open-bot/seed/opencode.json \
  '.permission = $seed[0].permission | .plugin = (((.plugin // []) | map(if . == "@openviking/opencode-plugin" or . == "@openviking/opencode-plugin@latest" or . == "@openviking/opencode-plugin@2026.12.10-2" then "/opt/open-bot/viking-v1/index.mjs" else . end) | unique | map(select(. != "/home/agent/.config/opencode/plugins/tool-guards.ts"))) + ["/home/agent/.config/opencode/plugins/tool-guards.ts"]) | .agent.build.prompt = $prompt | .agent.build.steps = $step_cap | .agent."build-unlimited" = (.agent.build | .prompt = $prompt | del(.steps)) | .agent.title = $seed[0].agent.title | .agent.namer = $seed[0].agent.namer | .mcp = ((.mcp // {}) | del(.blender)) | .agent = ((.agent // {}) | del(."blender-worker")) | .agent.build.tools = (((.agent.build.tools // {}) | delpaths([["blender_*"]])))' \
  /home/agent/.config/opencode/opencode.json > /tmp/oc-perm.json
mv /tmp/oc-perm.json /home/agent/.config/opencode/opencode.json
cp /opt/open-bot/seed/openviking-config.json /home/agent/.config/opencode/openviking-config.json
# The plugin's recall bounds go where the installed plugin reads them: the
# `plugin` section of ovcli.conf, by flat knob name. It no longer reads
# ~/.config/opencode/openviking-config.json (still copied above, for a cached
# older plugin), so bounds written only there were silently unapplied (#165).
# recallQueryFilters is declared by plugin 2026.10.14 and not applied to its
# recall: the wake rule is written for the version that applies it, in the
# plugin's own rule syntax (the character after the operator is the
# delimiter, so the pattern cannot use `/`), and /opt/open-bot/viking-knobs.ts
# says which written keys the installed plugin knows. Nothing here can keep
# a desktop from booting.
ovcli_plugin='{"recallLimit":6,"recallMaxTokens":1600,"recallDedupTurns":5,"recallQueryFilters":["d/^(?:\\[(?:late wake|stale snapshot)\\][^\\n]*\\n){0,2}\\[(council:|teammate\\]|teammate update from )/"]}'
cat > /home/agent/.openviking/ovcli.conf <<EOF
{"url":"${OPENVIKING_URL}","api_key":"${OPENVIKING_API_KEY}","plugin":${ovcli_plugin}}
EOF
chmod 600 /home/agent/.openviking/ovcli.conf
# A full recursive chown of the persistent home is slow (5 GB+), so only the
# subtrees that root tooling writes get one on every boot. A volume restore
# drops .open-bot/need-full-chown to request the whole-home pass.
if [ -f /home/agent/.open-bot/need-full-chown ]; then
  chown -R agent:agent /home/agent
  rm -f /home/agent/.open-bot/need-full-chown
fi
chown agent:agent \
  /home/agent/workspace \
  /home/agent/.config \
  /home/agent/.local \
  /home/agent/.local/share
# Only entries that are not already agent:agent are touched: a chown rewrites
# the ctime of every file it visits, and the file guards on the desktop
# compare ctime (#337). `-h` changes a symlink itself and never its target,
# as `chown -R` did: under `set -e` a dangling link would otherwise stop
# the boot here.
find \
  /home/agent/.open-bot \
  /home/agent/.local/bin \
  /home/agent/.config/opencode \
  /home/agent/.config/chromium \
  /home/agent/.config/chromium-threads \
  /home/agent/.openviking \
  /home/agent/.local/share/opencode \
  /home/agent/plugins-create \
  /home/agent/.bun \
  /tmp/opencode \
  '(' ! -user agent -o ! -group agent ')' \
  -exec chown -h agent:agent {} +
chmod 1777 /tmp/.X11-unix
# Bootstrap only an empty npm project. OpenCode owns subsequent upgrades
# and any custom dependencies. Stage as agent on the same volume; publish
# the manifest last so an interrupted copy cannot advertise a ready tree.
if [ -d /opt/open-bot/plugin-deps ]; then
  su -s /bin/sh agent -c '
    set -eu
    cd /home/agent/.config/opencode
    for path in package.json npm-shrinkwrap.json bun.lock bun.lockb yarn.lock pnpm-lock.yaml; do
      if [ -e "$path" ] || [ -L "$path" ]; then exit 0; fi
    done
    seed=/opt/open-bot/plugin-deps
    marker=node_modules/.open-bot-seeding
    # A staged tree carries its own recovery receipt across the rename.
    # Resume only a matching seed, never replace an existing lockfile.
    if [ -e node_modules ] || [ -L node_modules ]; then
      [ ! -L node_modules ] && [ -f "$marker" ] && [ ! -L "$marker" ] || exit 0
      cmp -s "$marker" "$seed/package-lock.json" || exit 0
    elif [ -e package-lock.json ] || [ -L package-lock.json ]; then
      exit 0
    fi
    stage=$(mktemp -d .plugin-deps.XXXXXXXX)
    trap "rm -rf -- $stage" EXIT
    if [ ! -e node_modules ]; then
      cp -R "$seed/node_modules" "$stage/"
      cp "$seed/package-lock.json" "$stage/$marker"
      mv -nT "$stage/node_modules" node_modules
      [ ! -e "$stage/node_modules" ] || exit 1
    fi
    for path in package-lock.json package.json; do
      if [ -e "$path" ] || [ -L "$path" ]; then
        [ -f "$path" ] && [ ! -L "$path" ] && cmp -s "$path" "$seed/$path" || exit 0
        continue
      fi
      cp "$seed/$path" "$stage/"
      mv -nT "$stage/$path" "$path"
      [ ! -e "$stage/$path" ] || exit 1
    done
    rm -f "$marker"
  ' || echo 'Plugin dependency seed unavailable; using OpenCode installer' >&2
fi
if [ -d /home/agent/workspace/shared ]; then
  chown agent:agent /home/agent/workspace/shared 2>/dev/null || true
  for d in /home/agent/workspace/shared/*; do
    [ -d "$d" ] && ! mountpoint -q "$d" && rmdir "$d" 2>/dev/null || true
  done
fi
# Package restore can download for minutes on a slow mirror; run it in the
# background so the desktop reports ready first. The delay lets plugin setup
# commands grab the dpkg lock first; restore-apt waits for the lock too.
rm -f /home/agent/.open-bot/apt-restore.done
(
  sleep 90
  if /opt/open-bot/restore-apt.sh >>/home/agent/.open-bot/apt-restore.log 2>&1; then
    touch /home/agent/.open-bot/apt-restore.done
  else
    echo "apt restore failed" >&2
  fi
  chown agent:agent /home/agent/.open-bot/apt-restore.log /home/agent/.open-bot/apt-restore.done 2>/dev/null || true
) &
# Daily disk housekeeping: stale thread browser profiles and package caches.
# First pass 30 minutes after boot, then once a day. The script writes its
# own JSON summary to ~/.open-bot/cleanup.log.
(
  sleep 1800
  while :; do
    /opt/open-bot/disk-cleanup.sh >/dev/null 2>&1 || true
    sleep 86400
  done
) &
run() {
  su -s /bin/sh agent -c "export HOME=/home/agent; $1"
}
# Run viking-knobs as agent (never as root with HOME=/home/agent, #387).
( run "bun /opt/open-bot/viking-knobs.ts >>/home/agent/.open-bot/viking-knobs.log 2>&1" || true ) &
# CLI subscription providers: merge the claude-code / muse-code /
# antigravity entries into opencode.json (idempotent; registry lives in
# the bridge module), then supervise the OpenAI-compatible bridge on
# 127.0.0.1:4760 that those providers point at. Login state is synced
# into auth.json by the control plane; a logged-out CLI simply stays
# disconnected.
run "bun /opt/open-bot/cli-bridge/apply-config.ts --boot" || true
(
  while true; do
    run "bun /opt/open-bot/cli-bridge/server.ts >>/home/agent/.open-bot/cli-bridge-daemon.log 2>&1" || true
    sleep 5
  done
) &
# Security watchdog: tails the local opencode event stream, triages model
# exchanges for injection/exfiltration patterns, reports findings to the
# control plane. No-ops while disabled in ~/.config/open-bot/watchdog.json.
(
  while true; do
    run "bun /opt/open-bot/watchdog-daemon.ts >>/home/agent/.open-bot/watchdog-daemon.log 2>&1" || true
    sleep 5
  done
) &
# Heal tool parts frozen in "running" by a previous kill before the server
# starts; at boot every running tool part is a corpse. Best effort.
run "bun /opt/open-bot/heal-stale-tools.ts" || true
(while true; do chmod 777 /tmp/.X11-unix/X* 2>/dev/null || true; sleep 2; done) &
run "ttyd -p 7681 -W -b /desktop/term bash" &
/opt/open-bot/apply-model.sh
# models.dev sets Workers AI output limits equal to the context window, so
# opencode sends max_tokens = context and Cloudflare rejects every request.
# Once the provider catalog cache exists, clamp output to context - 2048 via
# per-model config overrides, then restart opencode to pick them up.
(
  cache=/home/agent/.cache/opencode/models.json
  cfg=/home/agent/.config/opencode/opencode.json
  flag=/home/agent/.config/opencode/.workers-ai-limits
  while [ ! -f "$flag" ]; do
    if [ -f "$cache" ] && jq -e '."cloudflare-workers-ai".models' "$cache" >/dev/null 2>&1; then
      jq --slurpfile cat "$cache" '
        .provider["cloudflare-workers-ai"].models =
          ($cat[0]["cloudflare-workers-ai"].models
          | to_entries
          | map(.value.limit.output =
              ([.value.limit.output, .value.limit.context - 12288] | min))
          | from_entries)' "$cfg" > /tmp/oc-limits.json \
        && mv /tmp/oc-limits.json "$cfg" \
        && chown agent:agent "$cfg" \
        && touch "$flag" \
        && chown agent:agent "$flag" \
        && pkill -TERM -f "opencode serve" || true
    fi
    sleep 2
  done
) &
# Serve supervisor: restart opencode when it crashes, but exit cleanly (taking
# the container down) when docker stops us. setsid puts serve in its own
# process group so the TERM below reaches node, not just the su wrapper.
term_hit=0
on_term() {
  term_hit=1
  if [ -s /run/opencode.pid ]; then
    kill -s TERM -- "-$(cat /run/opencode.pid)" 2>/dev/null || true
  fi
}
trap on_term TERM INT
while true; do
  setsid su -s /bin/sh agent -c "export HOME=/home/agent; cd /home/agent/workspace && opencode serve --hostname 0.0.0.0 --port 4096" &
  echo $! > /run/opencode.pid
  wait $! || true
  if [ "$term_hit" = 1 ]; then
    exit 0
  fi
  sleep 1
done
