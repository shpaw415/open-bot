# Recovery only. This immutable compiler reproduces previously approved React bundles.
FROM oven/bun@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS react-v1
# Keep the CLI and both plugins on one reviewed multi-platform image.
FROM docker:28.3.3-cli@sha256:0135662b510037ea581d99c2e5929c5e01185139c0b86986a418bd4da0b98a44 AS cli
FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8
COPY --from=cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=cli /usr/local/libexec/docker/cli-plugins/ /usr/local/libexec/docker/cli-plugins/

RUN arch=$(dpkg --print-architecture) \
    && case "$arch" in \
         amd64|arm64) ;; \
         *) echo "unsupported architecture: $arch" >&2; exit 1 ;; \
       esac \
    && test "$(bun --version)" = "1.5.0" \
    && docker --version && docker compose version && docker buildx version \
    && apt-get update && apt-get install -y --no-install-recommends ca-certificates curl tar gzip util-linux \
    && rm -rf /var/lib/apt/lists/*

COPY --from=react-v1 /usr/local/bin/bun /opt/open-bot/react-v1/bun
WORKDIR /app
COPY package.json bun.lock tsconfig.json biome.json ./
# Install from the committed lockfile before source edits invalidate the cache.
# Keep a manifest line for every workspace. Recheck after copying the sources.
COPY apps/control/package.json apps/control/package.json
COPY apps/doc/package.json apps/doc/package.json
COPY apps/marketplace/package.json apps/marketplace/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/workers/review-worker/package.json apps/workers/review-worker/package.json
COPY packages/ai/package.json packages/ai/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/nav-dom/package.json packages/nav-dom/package.json
COPY packages/plugin-react/package.json packages/plugin-react/package.json
COPY packages/plugin-ui/package.json packages/plugin-ui/package.json
COPY packages/plugin-build/package.json packages/plugin-build/package.json
COPY packages/plugin-kit/package.json packages/plugin-kit/package.json
COPY packages/plugin-server/package.json packages/plugin-server/package.json
RUN --mount=type=cache,target=/root/.bun/install/cache bun install --frozen-lockfile
COPY apps ./apps
COPY auditions/first-login ./auditions/first-login
COPY auditions/interests/lines.json ./auditions/interests/lines.json
COPY auditions/interests/professional-v2/lines.json ./auditions/interests/professional-v2/lines.json
COPY packages ./packages
COPY images ./images
COPY scripts ./scripts
COPY config ./config
RUN bun install --frozen-lockfile \
    && /opt/open-bot/react-v1/bun packages/plugin-build/src/runtime.ts /opt/open-bot/react-v1.json \
    && bun run --cwd apps/web build

ENV OPEN_BOT_IN_DOCKER=1
ENV DATA_DIR=/data
EXPOSE 8787
CMD ["bun", "apps/control/src/index.ts"]
