#!/bin/sh
set -eu
state="${XDG_STATE_HOME:-$HOME/.local/state}/baton"
mkdir -p "$state"
for f in /seed/*.json; do
  [ -e "$state/$(basename "$f")" ] || cp "$f" "$state/"
done
exec node /app/packages/daemon/dist/index.js serve --transport tailscale "$@"
