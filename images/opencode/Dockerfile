# Recovery only. This immutable compiler reproduces previously approved React bundles.
FROM oven/bun@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS react-v1
FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS bun-runtime
FROM bun-runtime AS plugin-dev-build
WORKDIR /build
COPY --from=react-v1 /usr/local/bin/bun /opt/open-bot/react-v1/bun
COPY packages/plugin-build/ packages/plugin-build/
COPY packages/plugin-react/src/ packages/plugin-react/src/
COPY packages/plugin-ui/src/ packages/plugin-ui/src/
COPY packages/plugin-kit/ packages/plugin-kit/
COPY images/opencode/react-runtime/bun.lock packages/plugin-build/bun.lock
RUN cd packages/plugin-build && bun install --frozen-lockfile --ignore-scripts \
    && bun src/runtime.ts /build/react-v3.json \
    && bun src/runtime.ts /build/react-v2.json --previous \
    && /opt/open-bot/react-v1/bun src/runtime.ts /build/react-v1.json
RUN bun build packages/plugin-build/src/cli.ts --target=bun --outfile react-build.js \
    && bun build packages/plugin-build/src/dialog.ts --target=bun --outfile react-dialog.js \
    && bun build packages/plugin-build/src/new.ts --target=bun --outfile react-new.js
COPY packages/plugin-server/ packages/plugin-server/
COPY packages/nav-dom/ packages/nav-dom/
COPY apps/control/src/plugin-frame-bridge.ts apps/control/src/plugin-frame-proxy.ts apps/control/src/plugin-media-shim.ts apps/control/src/plugin-tab-stream-shim.ts apps/control/src/plugin-db-engine.ts apps/control/src/plugin-db-process.ts apps/control/src/
COPY apps/control/src/plugin-artifact.ts apps/control/src/env.ts apps/control/src/http-error.ts apps/control/src/
COPY apps/web/src/plugin-storage.ts apps/web/src/
COPY apps/web/src/theme-studio/ apps/web/src/theme-studio/
COPY apps/web/src/AgentOrb.tsx apps/web/src/AppearanceStage.tsx apps/web/src/appearance-context.ts apps/web/src/appearance-effects.ts apps/web/src/appearance-stage.css apps/web/src/appearance-protected.css apps/web/src/app.css apps/web/src/dialog-a11y.ts apps/web/src/back-nav.ts apps/web/src/dirty-form.ts apps/web/src/orb-motion.ts apps/web/src/notify-sound.ts apps/web/src/plugin-theme.ts apps/web/src/tool-colors.ts apps/web/src/
# AgentOrb uses dashboard text, including the language provider's shared imports.
COPY packages/message-sync/ packages/message-sync/
COPY packages/agent-ui/plugin-plan.ts packages/agent-ui/
COPY apps/web/src/dashboard-language.tsx apps/web/src/texts.ts apps/web/src/translate.ts apps/web/src/translations.ts apps/web/src/
COPY apps/web/src/api.ts apps/web/src/hooks.ts apps/web/src/notify.ts apps/web/src/chat-view.ts apps/web/src/council-receipt.ts apps/web/src/conversation-store.ts apps/web/src/message-page.ts apps/web/src/
COPY apps/web/src/desktop/desktop.css apps/web/src/desktop/
COPY apps/web/public/logo-mark.png theme-studio/
RUN ln -s /build/packages/plugin-build/node_modules apps/web/node_modules \
    && bun build apps/web/src/theme-studio/index.tsx --target browser --production --minify --outdir theme-studio
COPY scripts/plugin-configure.ts scripts/plugin-dev.ts scripts/plugin-theme-studio.ts scripts/plugin-dev-shell.ts scripts/preview-frame.ts scripts/plugin-compat-test.ts scripts/
COPY scripts/plugin-capabilities.ts scripts/plugin-capability-intents.ts scripts/
# Resolve the dependency-free workspace packages without installing the monorepo.
RUN mkdir -p node_modules/@open-bot /build/plugin-server \
    && ln -s /build/packages/plugin-kit node_modules/@open-bot/plugin-kit \
    && ln -s /build/packages/plugin-server node_modules/@open-bot/plugin-server \
    && ln -s /build/packages/nav-dom node_modules/@open-bot/nav-dom \
    && bun build --target=bun scripts/plugin-configure.ts --outfile /build/plugin-configure.js \
    && bun build --target=bun scripts/plugin-capabilities.ts --outfile /build/plugin-capabilities.js \
    && bun build --target=bun scripts/plugin-dev.ts --outfile /build/plugin-dev.js \
    && bun build --target=bun scripts/preview-frame.ts --outfile /build/preview-frame.js \
    && bun build --target=bun packages/plugin-server/src/index.ts --outfile /build/plugin-server/index.js \
    && bun build --target=bun --external=@open-bot/plugin-server scripts/plugin-compat-test.ts --outfile /build/plugin-compat-test.js

COPY apps/control/src/password-manager/protocol.ts apps/control/src/password-manager/protocol.ts
COPY scripts/ob-password.ts scripts/ob-password.ts
RUN bun build --target=bun scripts/ob-password.ts --outfile /build/ob-password

FROM debian:bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash ca-certificates curl gh git jq libatomic1 procps ripgrep rsync sudo unzip \
    gcc libc6-dev make \
    xvfb openbox chromium wmctrl xdotool xclip sqlite3 ffmpeg \
    python3 python3-pip python3-venv python3-pil \
    fonts-liberation \
    && rm -rf /var/lib/apt/lists/* \
    && arch=$(dpkg --print-architecture) \
    && case "$arch" in \
         amd64) ttyd_arch=x86_64; ttyd_sha=8a217c968aba172e0dbf3f34447218dc015bc4d5e59bf51db2f2cd12b7be4f55; node_arch=x64; node_sha=cb5c9ce9c80d7b8821e3a258543c71b939138cf17c74d5cc44bbe85d6dbc5ad8 ;; \
         arm64) ttyd_arch=aarch64; ttyd_sha=b38acadd89d1d396a0f5649aa52c539edbad07f4bc7348b27b4f4b7219dd4165; node_arch=arm64; node_sha=423a41bff8e2a2fa15e702fefe2919ef95823b2378744daccb8439302534b44f ;; \
         *) echo "unsupported architecture: $arch" >&2; exit 1 ;; \
       esac \
    && curl -fsSL -o /tmp/node.tar.gz "https://nodejs.org/dist/v26.10.0/node-v26.10.0-linux-${node_arch}.tar.gz" \
    && echo "${node_sha}  /tmp/node.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/node.tar.gz -C /usr/local --strip-components=1 \
    && rm /tmp/node.tar.gz \
    && node --version \
    && curl -fsSL -o /usr/local/bin/ttyd "https://github.com/tsl0922/ttyd/releases/download/1.7.7/ttyd.${ttyd_arch}" \
    && echo "${ttyd_sha}  /usr/local/bin/ttyd" | sha256sum -c - \
    && chmod 755 /usr/local/bin/ttyd \
    && python3 -m venv /opt/vncdotool \
    && /opt/vncdotool/bin/pip install --no-cache-dir vncdotool \
    && ln -sf /opt/vncdotool/bin/vncdo /usr/local/bin/vncdo

RUN arch=$(dpkg --print-architecture) \
 && if [ "$arch" = "amd64" ]; then \
      apt-get update \
      && curl -fsSL -o /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
      && apt-get install -y /tmp/chrome.deb \
      && rm -f /tmp/chrome.deb \
      && chmod 4755 /opt/google/chrome/chrome-sandbox \
      && rm -rf /var/lib/apt/lists/*; \
    fi

RUN --mount=type=bind,source=images/install-opencode.sh,target=/tmp/install-opencode.sh sh /tmp/install-opencode.sh \
    && useradd --create-home --shell /bin/bash agent \
    && mkdir -p /home/agent/.bun/install/cache \
    && chown -R agent:agent /home/agent/.bun

# Local plugins make OpenCode install its matching SDK on first use. Keep
# the lock and complete dependency tree outside both persistent volumes.
RUN version="$(opencode --version)" && test -n "$version" \
    && npm install --prefix /opt/open-bot/plugin-deps --ignore-scripts --no-audit --no-fund --save-exact "@opencode-ai/plugin@$version"

# Plugin-authoring toolchain: a pinned registry package that nothing in this
# repository feeds, so it is installed with the other downloads instead of
# behind the seed and script copies that change on most commits.
RUN npm install --prefix /opt/open-bot/ts --ignore-scripts --no-audit --no-fund --save-exact typescript@5.9.2 @types/bun@1.5.0 @types/react@19.1.12 @types/react-dom@19.1.9 \
    && ln -sf /opt/open-bot/ts/node_modules/.bin/tsc /usr/local/bin/tsc
# OpenCode 1.x needs a working v1 factory. Newer Viking versions export a
# no-op for it. The pinned plugin is installed here, with the other downloads;
# the check further down verifies actual MCP registration before shipping.
RUN npm install --ignore-scripts --no-audit --no-fund --prefix /opt/open-bot/viking-v1 @openviking/opencode-plugin@2026.12.2

COPY --from=bun-runtime /usr/local/bin/bun /usr/local/bin/bun
RUN test "$(bun --version)" = "1.5.0" \
    && mkdir -p /opt/cf-ai \
    && cd /opt/cf-ai \
    && bun add cloudflare-ai-worker-cli \
    && ln -sf /opt/cf-ai/node_modules/.bin/cf-ai /usr/local/bin/cf-ai \
    && chmod -R a+rx /opt/cf-ai

# Only the launchers belong in the persistent /usr/local volume. Docker
# copies that tree for each new desktop and boot checksums it on every wake.
# Keep the two optional installs independent. A previous image's launcher
# can survive on the volume, so never leave a partial install at its target.
# Even --version can create locks and links in the caller's home. Keep
# that build-time state out of the home Docker seeds for every new user.
RUN --mount=type=tmpfs,target=/home/agent chown agent:agent /home/agent \
    && if npm install -g --prefix /opt/claude-code @anthropic-ai/claude-code \
        && su -s /bin/sh agent -c '/opt/claude-code/bin/claude --version'; then \
      ln -s /opt/claude-code/bin/claude /usr/local/bin/claude; \
    else \
      rm -rf /opt/claude-code && echo "claude-code install failed; cli-bridge will report it missing"; \
    fi
RUN --mount=type=tmpfs,target=/home/agent chown agent:agent /home/agent \
    && if npm install -g --prefix /opt/codex @openai/codex \
        && su -s /bin/sh agent -c '/opt/codex/bin/codex --version'; then \
      ln -s /opt/codex/bin/codex /usr/local/bin/codex; \
    else \
      rm -rf /opt/codex && echo "codex install failed; cli-bridge will report it missing"; \
    fi
# Muse's launcher downloads its binary next to the launcher script, so
# it cannot live in root-owned /usr/local/bin: build a seed (launcher +
# pre-downloaded binary) that seed-muse.sh copies into ~/.local/bin at
# boot. The public channel download needs no login.
RUN mkdir -p /opt/muse-seed \
    && (curl -fsSL -o /opt/muse-seed/muse https://api.meta.ai/muse-launcher.sh \
     && chmod 755 /opt/muse-seed/muse \
     && MUSE_LAUNCHER_INSTALL=1 /opt/muse-seed/muse) \
    || echo "muse seed failed; the launcher downloads on first use instead"
# Antigravity CLI (the Gemini models of a Google AI plan) behind the
# /usr/local/bin/agy launcher (agy.sh): the binary is root-owned under
# /opt/antigravity — outside /usr/local so the boot snapshot does not
# carry a second copy — and takes its updates from the image. The state
# its version check writes as root is dropped again.
RUN curl -fsSL -o /tmp/agy-install.sh https://antigravity.google/cli/install.sh \
    && (HOME=/root bash /tmp/agy-install.sh --dir /opt/antigravity \
        && /opt/antigravity/agy --version) \
    ; rm -rf /tmp/agy-install.sh /root/.gemini /root/.config/antigravity /root/.cache/antigravity \
    ; [ -x /opt/antigravity/agy ] || echo "antigravity install failed; cli-bridge will report it missing"

# /usr/local is a persistent volume on the desktop: the entrypoint restores
# this copy over it at boot, so the image carries a second copy of everything
# installed there. Take it here, once, while the tree is stable and cached
# with the downloads above. The steps below only add small CLI files to
# /usr/local, and the last step syncs those into the copy (rsync, no rewrite),
# so a seed or script edit does not rebuild the entire snapshot.
RUN cp -a /usr/local /opt/image-usr-local

COPY images/opencode/gpio-3d /opt/gpio-3d
RUN python3 -m venv /opt/gpio-3d/venv \
    && /opt/gpio-3d/venv/bin/pip install --no-cache-dir --only-binary=:all: -r /opt/gpio-3d/requirements.txt \
    && /opt/gpio-3d/venv/bin/python -c "import trimesh, numpy, manifold3d" \
    && printf '#!/bin/sh\nset -eu\nexport PYTHONPATH="/opt/gpio-3d${PYTHONPATH:+:$PYTHONPATH}"\nexec /opt/gpio-3d/venv/bin/python -m gpio_3d "$@"\n' > /usr/local/bin/gpio-3d \
    && chmod 755 /usr/local/bin/gpio-3d \
    && chmod -R a+rX /opt/gpio-3d

COPY images/opencode/seed /opt/open-bot/seed
COPY examples/voice-tools/open-bot.plugin.json examples/voice-tools/main.tsx examples/voice-tools/index.html examples/voice-tools/server.ts /opt/open-bot/seed/skills/plugin-creator/examples/voice-tools/
COPY examples/embedded-dashboards/open-bot.plugin.json examples/embedded-dashboards/main.tsx examples/embedded-dashboards/index.html examples/embedded-dashboards/server.ts /opt/open-bot/seed/skills/plugin-creator/examples/embedded-dashboards/
COPY examples/agent-dialogs/design.json examples/agent-dialogs/preview.tsx examples/agent-dialogs/preview.html examples/agent-dialogs/multi-dashboard.tsx /opt/open-bot/seed/skills/ui/examples/
# Ship only the reviewed starter files. A checkout can contain local build archives.
COPY examples/workers/intake/open-bot.plugin.json examples/workers/intake/worker.ts /opt/open-bot/seed/skills/worker/examples/intake/
COPY examples/workers/ledger/open-bot.plugin.json examples/workers/ledger/worker.ts /opt/open-bot/seed/skills/worker/examples/ledger/
COPY examples/workers/sensor-hook/open-bot.plugin.json examples/workers/sensor-hook/worker.ts /opt/open-bot/seed/skills/worker/examples/sensor-hook/
COPY examples/workers/station-log/open-bot.plugin.json examples/workers/station-log/worker.ts /opt/open-bot/seed/skills/worker/examples/station-log/
COPY examples/workers/room-counter/open-bot.plugin.json examples/workers/room-counter/worker.ts /opt/open-bot/seed/skills/worker/examples/room-counter/
COPY examples/workers/live-room/open-bot.plugin.json examples/workers/live-room/worker.ts /opt/open-bot/seed/skills/worker/examples/live-room/
COPY examples/workers/occupancy/open-bot.plugin.json examples/workers/occupancy/worker.ts /opt/open-bot/seed/skills/worker/examples/occupancy/
COPY examples/sites/field-notes/open-bot.app.json /opt/open-bot/seed/skills/worker/examples/field-notes/
COPY examples/sites/field-notes/public/index.html examples/sites/field-notes/public/notes.css /opt/open-bot/seed/skills/worker/examples/field-notes/public/
COPY examples/sites/field-notes-live/open-bot.app.json /opt/open-bot/seed/skills/worker/examples/field-notes-live/
COPY examples/sites/field-notes-live/public/index.html /opt/open-bot/seed/skills/worker/examples/field-notes-live/public/
COPY examples/sites/field-notes-live/src/worker.ts /opt/open-bot/seed/skills/worker/examples/field-notes-live/src/
COPY packages/plugin-kit/schema/open-bot.plugin.schema.json /opt/open-bot/seed/skills/plugin/open-bot.plugin.schema.json
COPY packages/plugin-kit/src/sdk.ts /opt/open-bot/seed/skills/plugin/sdk.ts
COPY scripts/opencode-auth.sh /opt/open-bot/opencode-auth.sh
COPY scripts/ob-cron.sh /usr/local/bin/ob-cron
COPY scripts/ob-persona.sh /usr/local/bin/ob-persona
COPY scripts/ob-project.sh /usr/local/bin/ob-project
COPY scripts/ob-group.sh /usr/local/bin/ob-group
COPY --chmod=755 scripts/ob-tour.sh /usr/local/bin/ob-tour
COPY --chmod=755 scripts/ob-ui.sh /usr/local/bin/ob-ui
COPY --chmod=755 scripts/ob-pack.sh /usr/local/bin/ob-pack
COPY --chmod=755 scripts/ob-db.sh /usr/local/bin/ob-db
COPY --chmod=755 scripts/ob-stack.sh /usr/local/bin/ob-stack
COPY scripts/ob-skill.sh /usr/local/bin/ob-skill
COPY --chmod=755 scripts/ob-viking.sh /usr/local/bin/ob-viking
COPY --chmod=755 scripts/ob-web-search.sh /usr/local/bin/ob-web-search
COPY scripts/ob-report.sh /usr/local/bin/ob-report
COPY scripts/ob-thread.sh /usr/local/bin/ob-thread
COPY --chmod=755 scripts/ob-ask.sh /usr/local/bin/ob-ask
COPY --chmod=755 scripts/ob-experience.sh /usr/local/bin/ob-experience
COPY scripts/ob-media.sh /usr/local/bin/ob-media
COPY scripts/ob-api-key.sh /usr/local/bin/ob-api-key
COPY --from=plugin-dev-build --chmod=755 /build/ob-password /usr/local/bin/ob-password
COPY --chmod=755 scripts/ob-secret.sh /usr/local/bin/ob-secret
COPY scripts/ob-config.sh /usr/local/bin/ob-config
COPY examples/inference-provider/ /opt/open-bot/templates/provider-http/
COPY examples/ai-connector/ /opt/open-bot/templates/provider-adapter/
COPY examples/inference-runtime/ /opt/open-bot/templates/provider-agent/
COPY packages/plugin-kit/src/connector.ts /opt/open-bot/templates/provider-adapter/connector.ts
COPY scripts/ob-plugin.sh /usr/local/bin/ob-plugin
COPY images/opencode/plugin-verify.ts /opt/open-bot/plugin-verify.ts
COPY --from=react-v1 /usr/local/bin/bun /opt/open-bot/react-v1/bun
COPY --from=plugin-dev-build /build/react-v1.json /build/react-v2.json /build/react-v3.json /build/react-build.js /build/react-dialog.js /build/react-new.js /opt/open-bot/
COPY packages/plugin-build/starter/ /opt/open-bot/starter/
COPY packages/plugin-react/src/ /opt/open-bot/plugin-react/src/
COPY packages/plugin-ui/src/ /opt/open-bot/plugin-ui/src/
COPY --from=plugin-dev-build /build/theme-studio/ /opt/open-bot/theme-studio/
COPY --from=plugin-dev-build /build/plugin-configure.js /opt/open-bot/plugin-configure.js
COPY --from=plugin-dev-build /build/plugin-capabilities.js /opt/open-bot/plugin-capabilities.js
COPY --from=plugin-dev-build /build/plugin-dev.js /opt/open-bot/plugin-dev.js
COPY --from=plugin-dev-build /build/preview-frame.js /opt/open-bot/preview-frame.js
COPY --from=plugin-dev-build /build/plugin-compat-test.js /opt/open-bot/plugin-compat-test.js
COPY --from=plugin-dev-build /build/plugin-server/index.js /opt/open-bot/node_modules/@open-bot/plugin-server/index.js
COPY packages/plugin-server/dist/index.d.ts /opt/open-bot/node_modules/@open-bot/plugin-server/index.d.ts
RUN printf '{"name":"@open-bot/plugin-server","version":"1.1.0","type":"module","main":"./index.js","types":"./index.d.ts","exports":{".":{"types":"./index.d.ts","default":"./index.js"}}}\n' \
      > /opt/open-bot/node_modules/@open-bot/plugin-server/package.json \
    && printf 'throw new Error("Subpath imports from @open-bot/plugin-server/* are forbidden");\n' \
      > /opt/open-bot/plugin-server-forbidden.ts \
    && printf '{"compilerOptions":{"jsx":"react-jsx","paths":{"@open-bot/plugin-server":["/opt/open-bot/node_modules/@open-bot/plugin-server"],"@open-bot/plugin-server/*":["/opt/open-bot/plugin-server-forbidden.ts"]}}}\n' \
      > /opt/open-bot/plugin-server-tsconfig.json \
    && : > /opt/open-bot/empty-bunfig.toml \
    && chmod -R a+rX /opt/open-bot/node_modules/@open-bot/plugin-server /opt/open-bot/ts /opt/open-bot/plugin-compat-test.js /opt/open-bot/plugin-server-forbidden.ts /opt/open-bot/plugin-server-tsconfig.json /opt/open-bot/empty-bunfig.toml
ENV NODE_PATH=/opt/open-bot/node_modules
RUN cd / \
    && test "$(bun --version)" = "1.5.0" \
    && tsc --version \
    && test -f /opt/open-bot/plugin-compat-test.js \
    && bun --install=disable --config=/opt/open-bot/empty-bunfig.toml --tsconfig-override=/opt/open-bot/plugin-server-tsconfig.json -e 'import { servePlugin, definePluginServer, verifyPluginServer } from "@open-bot/plugin-server"; if (typeof servePlugin !== "function" || typeof verifyPluginServer !== "function") process.exit(1); const s = Bun.serve({ port: 0, fetch: () => new Response("ok") }); const hasReload = typeof s.reload === "function"; s.stop(true); if (!hasReload) process.exit(1)' \
    && ! bun --install=disable --config=/opt/open-bot/empty-bunfig.toml --tsconfig-override=/opt/open-bot/plugin-server-tsconfig.json -e 'import "@open-bot/plugin-server/forbidden-probe"' 2>/dev/null \
    && tmp=$(mktemp -d) && printf 'export const x = 1\n' > "$tmp/a.ts" && bun build "$tmp/a.ts" --target=bun --metafile="$tmp/m.json" --outfile="$tmp/o.js" && test -s "$tmp/m.json" && rm -rf "$tmp" \
    && ! grep -Eq 'from[[:space:]]+["'\''](\.\.?/|@open-bot/plugin-kit)' /opt/open-bot/node_modules/@open-bot/plugin-server/index.d.ts
COPY scripts/ob-backup.sh /usr/local/bin/ob-backup
COPY scripts/ob-reset.sh /usr/local/bin/ob-reset
COPY images/opencode/apply-plugin-auth.sh /opt/open-bot/apply-plugin-auth.sh
# viking-v1 factory check; the pinned plugin itself is installed above.
COPY images/opencode/viking-v1.mjs /opt/open-bot/viking-v1/index.mjs
RUN OPENVIKING_URL=http://127.0.0.1:1 OPENVIKING_API_KEY=fixture bun -e 'const {default:plugin}=await import("/opt/open-bot/viking-v1/index.mjs"); const hooks=await plugin({directory:"/tmp",client:{}}); const config={}; await hooks.config(config); const server=config.mcp?.openviking; if(!server?.command || !(server.timeout >= 270000) || !(Number(server.environment?.OPENVIKING_TIMEOUT_MS) >= 255000) || !hooks["chat.message"]) process.exit(1)'
COPY images/opencode/entrypoint.sh /opt/open-bot/entrypoint.sh
COPY images/opencode/viking-knobs.ts /opt/open-bot/viking-knobs.ts
COPY images/opencode/workers-ai-limits.ts /opt/open-bot/workers-ai-limits.ts
COPY images/opencode/apply-model.sh /opt/open-bot/apply-model.sh
COPY images/opencode/apply-image-auth.sh /opt/open-bot/apply-image-auth.sh
COPY images/opencode/gen-image.ts /opt/open-bot/gen-image.ts
COPY images/opencode/defringe.py /opt/open-bot/defringe.py
RUN ln -sf /opt/open-bot/gen-image.ts /usr/local/bin/gen-image \
    && ln -sf /opt/open-bot/defringe.py /usr/local/bin/defringe \
    && chmod 755 /opt/open-bot/gen-image.ts /opt/open-bot/defringe.py
COPY images/opencode/apply-video-auth.sh /opt/open-bot/apply-video-auth.sh
COPY images/opencode/gen-video.ts /opt/open-bot/gen-video.ts
RUN ln -sf /opt/open-bot/gen-video.ts /usr/local/bin/gen-video \
    && chmod 755 /opt/open-bot/gen-video.ts
COPY images/opencode/apply-model3d-auth.sh /opt/open-bot/apply-model3d-auth.sh
COPY images/opencode/gen-3d.ts /opt/open-bot/gen-3d.ts
RUN ln -sf /opt/open-bot/gen-3d.ts /usr/local/bin/gen-3d \
    && chmod 755 /opt/open-bot/gen-3d.ts
COPY images/opencode/apply-system1.sh /opt/open-bot/apply-system1.sh
COPY images/opencode/apply-chat-auth.sh /opt/open-bot/apply-chat-auth.sh
COPY images/opencode/apply-opencode-auth.sh /opt/open-bot/apply-opencode-auth.sh
COPY --chmod=755 images/opencode/apply-provider-oauth.sh /opt/open-bot/apply-provider-oauth.sh
COPY images/opencode/apply-watchdog.sh /opt/open-bot/apply-watchdog.sh
COPY images/opencode/apply-agent-cap.sh /opt/open-bot/apply-agent-cap.sh
COPY images/opencode/watchdog-daemon.ts /opt/open-bot/watchdog-daemon.ts
COPY apps/control/src/watchdog-rules.ts /opt/open-bot/watchdog-rules.ts
COPY apps/control/src/nav /opt/open-bot/nav
COPY packages/nav-dom /opt/open-bot/node_modules/@open-bot/nav-dom
RUN bun -e 'await import("/opt/open-bot/nav/page.ts"); await import("/opt/open-bot/nav/chrome.ts")'
COPY apps/control/src/cli-bridge /opt/open-bot/cli-bridge
COPY images/opencode/cli-status.sh /opt/open-bot/cli-status.sh
COPY images/opencode/seed-muse.sh /opt/open-bot/seed-muse.sh
COPY images/opencode/agy.sh /usr/local/bin/agy
COPY images/opencode/close-screen-browser.ts images/opencode/chrome-profile.py images/opencode/chrome-profile.sh images/opencode/screen-guard.sh images/opencode/screen-ticket.sh /opt/open-bot/
RUN chmod 755 /opt/open-bot/chrome-profile.sh
COPY images/opencode/screen-up.sh /opt/open-bot/screen-up.sh
COPY images/opencode/screen-down.sh /opt/open-bot/screen-down.sh
COPY images/opencode/screen-list.sh /opt/open-bot/screen-list.sh
COPY images/opencode/disk-cleanup.sh /opt/open-bot/disk-cleanup.sh
COPY images/opencode/heal-stale-tools.ts /opt/open-bot/heal-stale-tools.ts
COPY images/opencode/sync-chromium.sh /opt/open-bot/sync-chromium.sh
COPY images/opencode/record-apt.sh /opt/open-bot/record-apt.sh
COPY images/opencode/restore-apt.sh /opt/open-bot/restore-apt.sh
COPY images/opencode/apt-persist.conf /etc/apt/apt.conf.d/99open-bot-persist
COPY images/opencode/preview-server.ts /opt/open-bot/preview-server.ts
COPY images/opencode/preview-spawn.ts /opt/open-bot/preview-spawn.ts
COPY images/opencode/ob-preview.sh /usr/local/bin/ob-preview
COPY images/opencode/ob-vnc.sh /usr/local/bin/ob-vnc
COPY images/opencode/ob-app.sh /usr/local/bin/ob-app
COPY images/opencode/ob-process.sh /usr/local/bin/ob-process
COPY images/opencode/ob-page.sh /usr/local/bin/ob-page
COPY images/opencode/ob-chrome.sh /usr/local/bin/ob-chrome
COPY images/opencode/record.ts /opt/open-bot/record.ts
COPY images/opencode/xrecord.py /opt/open-bot/xrecord.py
COPY images/opencode/ob-record.sh /usr/local/bin/ob-record
COPY images/opencode/screen-heal.sh /opt/open-bot/screen-heal.sh
COPY images/opencode/screen-ensure.sh /opt/open-bot/screen-ensure.sh
COPY images/opencode/xcap.py /opt/open-bot/xcap.py
COPY images/opencode/xshot.ts /opt/open-bot/xshot.ts
COPY images/opencode/hittest.ts /opt/open-bot/hittest.ts
COPY images/opencode/coord.ts /opt/open-bot/coord.ts
COPY --chmod=755 images/opencode/browser-v1.sh /opt/open-bot/browser-v1
COPY --chmod=755 images/opencode/ob-blood.ts /usr/local/bin/ob-blood
COPY images/opencode/ob-nav.sh /usr/local/bin/ob-nav
COPY images/opencode/ob-system1.sh /usr/local/bin/ob-system1
COPY images/opencode/chromium-policy.json /etc/chromium/policies/managed/open-bot.json
COPY images/opencode/chromium-policy.json /etc/opt/chrome/policies/managed/open-bot.json
COPY scripts/ob-improve.sh /usr/local/bin/ob-improve
COPY images/opencode/ob-memory.sh /usr/local/bin/ob-memory
# /usr/local/bin is on the desktop's persistent volume and can be user-owned.
COPY --chown=0:0 --chmod=0555 images/opencode/ob-sandbox.sh /usr/bin/ob-sandbox
COPY images/opencode/ob-tab-sweep.sh /usr/local/bin/ob-tab-sweep
COPY scripts/ob-pages-logs.ts /opt/open-bot/ob-pages-logs.ts
COPY scripts/ob-pages-logs.sh /usr/local/bin/ob-pages-logs
RUN ln -s /usr/bin/ob-sandbox /usr/local/bin/ob-sandbox \
     && chmod 755 /usr/local/bin/ob-improve \
     && chmod 755 /usr/local/bin/ob-chrome /usr/local/bin/ob-record /opt/open-bot/record.ts /opt/open-bot/screen-heal.sh /opt/open-bot/screen-ensure.sh
RUN LC_ALL=C apt-mark showmanual | LC_ALL=C sort > /opt/open-bot/apt-baseline \
     && chmod 755 /usr/local/bin/ob-ui /usr/local/bin/ob-vnc /usr/local/bin/ob-app /usr/local/bin/ob-process /usr/local/bin/ob-nav /usr/local/bin/ob-system1 /usr/local/bin/ob-cron /usr/local/bin/ob-persona /usr/local/bin/ob-project /usr/local/bin/ob-report /usr/local/bin/ob-thread /usr/local/bin/ob-media /usr/local/bin/ob-api-key /usr/local/bin/ob-config /usr/local/bin/ob-page /usr/local/bin/ob-plugin /usr/local/bin/ob-backup /usr/local/bin/ob-reset /usr/local/bin/ob-preview /usr/local/bin/ob-memory /usr/local/bin/ob-tab-sweep /usr/local/bin/ob-pages-logs /opt/open-bot/ob-pages-logs.ts /opt/open-bot/preview-server.ts /opt/open-bot/preview-spawn.ts /usr/local/bin/agy \
     && rsync -aHAX --delete /usr/local/ /opt/image-usr-local/ \
    && printf 'Defaults:agent always_set_home\nagent ALL=(ALL) NOPASSWD:ALL\n' > /etc/sudoers.d/open-bot-agent \
    && chmod 440 /etc/sudoers.d/open-bot-agent \
    && visudo -cf /etc/sudoers.d/open-bot-agent \
      && chmod 755 /opt/open-bot/cli-status.sh /opt/open-bot/seed-muse.sh /opt/open-bot/cli-bridge/server.ts /opt/open-bot/cli-bridge/providers.ts /opt/open-bot/cli-bridge/harness.ts /opt/open-bot/cli-bridge/session.ts /opt/open-bot/cli-bridge/apply-config.ts /opt/open-bot/cli-bridge/antigravity.ts /opt/open-bot/cli-bridge/subscription-usage.ts /usr/local/bin/agy \
      && chmod 755 /opt/open-bot/opencode-auth.sh /opt/open-bot/entrypoint.sh /opt/open-bot/apply-model.sh /opt/open-bot/apply-image-auth.sh /opt/open-bot/apply-video-auth.sh /opt/open-bot/apply-model3d-auth.sh /opt/open-bot/apply-system1.sh /opt/open-bot/apply-chat-auth.sh /opt/open-bot/apply-opencode-auth.sh /opt/open-bot/apply-watchdog.sh /opt/open-bot/apply-plugin-auth.sh /opt/open-bot/watchdog-daemon.ts /opt/open-bot/watchdog-rules.ts /opt/open-bot/screen-up.sh /opt/open-bot/screen-down.sh /opt/open-bot/screen-list.sh /opt/open-bot/sync-chromium.sh /opt/open-bot/disk-cleanup.sh /opt/open-bot/heal-stale-tools.ts /opt/open-bot/record-apt.sh /opt/open-bot/restore-apt.sh /usr/local/bin/ob-vnc /usr/local/bin/ob-app /usr/local/bin/ob-process /usr/local/bin/ob-nav /usr/local/bin/ob-system1 /usr/local/bin/ob-cron /usr/local/bin/ob-persona /usr/local/bin/ob-project /usr/local/bin/ob-report /usr/local/bin/ob-thread /usr/local/bin/ob-media /usr/local/bin/ob-api-key /usr/local/bin/ob-plugin /usr/local/bin/ob-backup /usr/local/bin/ob-reset /usr/local/bin/ob-preview /usr/local/bin/ob-memory /opt/image-usr-local/bin/ob-vnc /opt/image-usr-local/bin/ob-app /opt/image-usr-local/bin/ob-process /opt/image-usr-local/bin/ob-nav /opt/image-usr-local/bin/ob-system1 /opt/image-usr-local/bin/ob-cron /opt/image-usr-local/bin/ob-persona /opt/image-usr-local/bin/ob-project /opt/image-usr-local/bin/ob-report /opt/image-usr-local/bin/ob-thread /opt/image-usr-local/bin/ob-media /opt/image-usr-local/bin/ob-api-key /opt/image-usr-local/bin/ob-plugin /opt/image-usr-local/bin/ob-page /opt/image-usr-local/bin/ob-backup /opt/image-usr-local/bin/ob-reset /opt/image-usr-local/bin/ob-preview /opt/image-usr-local/bin/ob-memory /opt/image-usr-local/bin/ob-tab-sweep /opt/image-usr-local/bin/ob-pages-logs /opt/image-usr-local/bin/ob-ui \
    && touch /opt/open-bot/instance

USER root
ENTRYPOINT ["/opt/open-bot/entrypoint.sh"]
