FROM docker:28.3.3-cli AS cli
FROM oven/bun:1.4.5
COPY --from=cli /usr/local/libexec/docker/cli-plugins/ /usr/local/libexec/docker/cli-plugins/

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl tar gzip \
    && arch=$(dpkg --print-architecture) \
    && case "$arch" in \
         amd64) docker_arch=x86_64 ;; \
         arm64) docker_arch=aarch64 ;; \
         *) echo "unsupported architecture: $arch" >&2; exit 1 ;; \
       esac \
    && curl -fsSL "https://download.docker.com/linux/static/stable/${docker_arch}/docker-28.3.3.tgz" \
      | tar -xz -C /usr/local/bin --strip-components=1 docker/docker \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json bun.lock* tsconfig.json biome.json ./
COPY apps ./apps
COPY auditions/first-login ./auditions/first-login
COPY auditions/interests/lines.json ./auditions/interests/lines.json
COPY auditions/interests/professional-v2/lines.json ./auditions/interests/professional-v2/lines.json
COPY packages ./packages
COPY images ./images
COPY scripts ./scripts
COPY config ./config
RUN bun install && bun run --cwd apps/web build

ENV OPEN_BOT_IN_DOCKER=1
ENV DATA_DIR=/data
EXPOSE 8787
CMD ["bun", "apps/control/src/index.ts"]
