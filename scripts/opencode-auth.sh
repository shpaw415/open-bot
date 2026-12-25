#!/bin/sh
set -eu
if [ ! -f /opt/open-bot/instance ]; then
  echo "refusing to run outside an open-bot opencode container" >&2
  exit 1
fi
case "${HOME:-}" in
  /tmp/ob-oauth-login-[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]-[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]-[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]-[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]-[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F])
    export HOME
    export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
    export XDG_DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
    ;;
  *)
    export HOME=/home/agent
    export XDG_CONFIG_HOME=/home/agent/.config
    export XDG_DATA_HOME=/home/agent/.local/share
    ;;
esac
cd /home/agent/workspace
if [ -n "${OB_AUTH_PROVIDER:-}" ]; then
  set -- "$@" --provider "$OB_AUTH_PROVIDER"
fi
if [ -n "${OB_AUTH_METHOD:-}" ]; then
  set -- "$@" --method "$OB_AUTH_METHOD"
fi
exec opencode auth "$@"
