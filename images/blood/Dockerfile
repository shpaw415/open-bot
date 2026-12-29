FROM debian:bookworm-slim@sha256:3783cc01769c7b2b1b83a5c5ad96c815348e28ed7da68e2e3687004faa906251 AS fonts
COPY fonts.deb /
RUN dpkg-deb -x /fonts.deb /fonts
FROM debian:bookworm-slim@sha256:3783cc01769c7b2b1b83a5c5ad96c815348e28ed7da68e2e3687004faa906251
COPY --from=fonts /fonts/usr/share/ /usr/share/
COPY package /opt/blood
COPY render /opt/render
ENV HOME=/tmp BLOOD_BROWSER_NO_UPDATE_NOTIFIER=1
LABEL org.open-bot.blood="offline-v1"
USER 65534:65534
ENTRYPOINT ["/bin/sh","/opt/render"]
