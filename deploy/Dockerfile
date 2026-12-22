# Recovery only. This immutable compiler reproduces previously approved React bundles.
FROM oven/bun@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS react-v1
FROM docker:28.3.3-cli AS cli
FROM oven/bun:1.5.0
COPY --from=cli /usr/local/libexec/docker/cli-plugins/ /usr/local/libexec/docker/cli-plugins/

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl tar gzip util-linux \
    && arch=$(dpkg --print-architecture) \
    && case "$arch" in \
         amd64) docker_arch=x86_64 ;; \
         arm64) docker_arch=aarch64 ;; \
         *) echo "unsupported architecture: $arch" >&2; exit 1 ;; \
       esac \
    && curl -fsSL "https://download.docker.com/linux/static/stable/${docker_arch}/docker-28.3.3.tgz" \
      | tar -xz -C /usr/local/bin --strip-components=1 docker/docker \
    && rm -rf /var/lib/apt/lists/*

COPY --from=react-v1 /usr/local/bin/bun /opt/open-bot/react-v1/bun
WORKDIR /app
COPY package.json bun.lock* tsconfig.json biome.json ./
# Workspace manifests alone first: `bun install` then caches on the lockfile
# and the manifests, and a source edit no longer re-installs the monorepo.
# A new workspace needs a line here. Without one, the first install rewrites
# the lockfile without it and the frozen install after the sources fails the
# build, naming the lockfile: that is the net.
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
RUN --mount=type=cache,target=/root/.bun/install/cache bun install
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
