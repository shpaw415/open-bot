# Stage 2 pilot. Only linux/amd64 has been exercised.
FROM oven/bun@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS supervisor
FROM supabase/edge-runtime@sha256:4d50831a5151f3c35a984c0ff939051634b24800e5d9e1093efc3395d34746f2
COPY --from=supervisor /usr/local/bin/bun /usr/local/bin/bun
COPY main /opt/main
COPY supervisor.js guest.js /opt/
LABEL org.open-bot.worker.invocation="ack-v1"
USER 65534:65534
ENV HOME=/tmp DENO_DIR=/tmp/deno
ENTRYPOINT ["/usr/local/bin/bun", "--no-install", "/opt/supervisor.js"]
