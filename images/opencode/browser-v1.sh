#!/bin/sh
# A mounted /usr/local may still contain the previous image's clients.
set -eu
for name in ob-blood ob-chrome ob-page ob-nav ob-vnc ob-record ob-app; do
  test -x "/usr/local/bin/$name"
  cmp -s "/usr/local/bin/$name" "/opt/image-usr-local/bin/$name"
done
test -r /opt/open-bot/screen-guard.sh
test -r /opt/open-bot/screen-ticket.sh
echo v1
