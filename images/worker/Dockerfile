# Stage 2 pilot. Only linux/amd64 has been exercised.
FROM oven/bun@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS supervisor
FROM supabase/edge-runtime@sha256:4d50831a5151f3c35a984c0ff939051634b24800e5d9e1093efc3395d34746f2
COPY --from=supervisor /usr/local/bin/bun /usr/local/bin/bun
COPY main /opt/main
COPY supervisor.js guest.js /opt/
LABEL org.open-bot.worker.invocation="ack-v1"
USER 65534:65534
ENV HOME=/tmp DENO_DIR=/tmp/deno
ENTRYPOINT ["/usr/local/bin/bun", "--no-install", "/opt/supervisor.js"]
