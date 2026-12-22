#!/bin/sh
set -eu
cd /app
baton() { node packages/daemon/dist/index.js "$@"; }

mkdir -p /data/projects /data/codex /data/elsewhere
rm -f /data/replay.done

if [ -n "${REPO:-}" ]; then
  work="/work/$REPO"
  mkdir -p "$work"
  if [ ! -d "$work/.git" ]; then
    git -C "$work" init -q -b main
    git -C "$work" remote add origin "https://github.com/acme/$REPO.git"
  fi
  baton share "$work" --state-file /data/state.json
  set -- --cwd "$work"
else
  baton share "${SHARE:-/}" --state-file /data/state.json
  set --
fi

(
  baton replay "packages/core/test/fixtures/$FIXTURE" \
    --projects-dir /data/projects --codex-dir /data/codex --as "$NAME" --seed "$NAME" "$@" \
    --speed "${SPEED:-20}" --max-gap "${MAX_GAP:-2}" --log-level warn
  touch /data/replay.done
) &

while true; do
  node packages/daemon/dist/index.js start --server "$BATON_SERVER" --name "$NAME" \
    --projects-dir /data/projects --codex-dir /data/codex --state-file /data/state.json \
    --log-level "${LOG_LEVEL:-info}" &
  echo $! > /data/daemon.pid
  wait $! || echo "daemon exited with $?, restarting" >&2
  sleep 1
done
