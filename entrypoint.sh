#!/bin/bash

# Adjust node user UID/GID at runtime if PUID/PGID are set
PUID=${PUID:-1000}
PGID=${PGID:-1000}

if [ "$(id -u node)" != "$PUID" ] || [ "$(id -g node)" != "$PGID" ]; then
  groupmod -o -g "$PGID" node
  usermod -o -u "$PUID" node
  chown -R node:node /home/node
fi

# gosu initializes groups from /etc/group when switching to node.
if [ "${SUBSYNC_WHISPER_GPU:-0}" = 1 ]; then
  for device in /dev/dri/renderD*; do
    [ -c "$device" ] || continue
    render_gid=$(stat -c '%g' "$device") || exit 1
    [ "$render_gid" -ne 0 ] || continue
    render_group=$(getent group "$render_gid" | cut -d: -f1)
    if [ -z "$render_group" ]; then
      render_group="gpu-render-$render_gid"
      groupadd -g "$render_gid" "$render_group" || exit 1
    fi
    usermod -aG "$render_group" node || exit 1
  done
fi

# Always fix ownership on /app/data — it's a mounted volume with unpredictable ownership
mkdir -p /app/data/subsync
chown -R node:node /app/data

gosu node timeout 8 /opt/subsync/bin/python /app/dist/subsyncBridge.py --startup-report 2>/dev/null ||
  echo "Startup diagnostic could not complete" >&2

case "${SUBSYNC_SPEECH_ENGINE:-sphinx}" in
  vosk|whisper)
    gosu node timeout 180 /opt/subsync/bin/python /app/dist/subsyncBridge.py --prepare-models \
      "${SUBSYNC_LOCK_PATH:-/home/node/.config/subsync/.subsyncarr.lock}" ||
      echo "SubSync model preparation failed at startup; a run can retry the download" >&2
    ;;
esac

exec gosu node "$@"
