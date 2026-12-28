#!/bin/sh
set -e

# Adjust node user UID/GID at runtime if PUID/PGID are set
validate_id() {
  case "$2" in
    ''|*[!0-9]*|0?*) ;;
    *) if [ "${#2}" -le 10 ] && [ "$2" -le 4294967294 ]; then return 0; fi ;;
  esac
  echo "Invalid $1. Expected a decimal ID between 0 and 4294967294." >&2
  exit 1
}

PUID=${PUID-1000}
PGID=${PGID-1000}
validate_id PUID "$PUID"
validate_id PGID "$PGID"

if [ "$(id -u node)" != "$PUID" ] || [ "$(id -g node)" != "$PGID" ]; then
  groupmod -o -g "$PGID" node
  usermod -o -u "$PUID" node
  if [ "$(id -u node)" != "$PUID" ] || [ "$(id -g node)" != "$PGID" ]; then
    echo "Could not apply PUID and PGID to node" >&2
    exit 1
  fi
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

# Some writable network mounts do not allow ownership changes.
# Avoid unnecessary metadata writes on already-owned files.
if ! find /app/data \( ! -user "$PUID" -o ! -group "$PGID" \) -exec chown -h node:node {} + 2>/dev/null; then
  echo "Could not change data ownership. Checking access as node." >&2
fi

subsync_enabled=$(gosu node node -e 'process.stdout.write(String(require("/app/dist/config").getEnabledEngines().includes("subsync")))')

# Ownership alone does not guarantee write access on a mounted filesystem.
gosu node sh -ec '
  check_dir() {
    mkdir -p "$1"
    test -r "$1" || { echo "Directory is not readable by node: $1" >&2; exit 1; }
    probe=$(mktemp "$1/.write-test.XXXXXXXX")
    rm "$probe"
  }
  db=${DB_PATH:-/app/data/subsyncarr-plus.db}
  db_dir=$(dirname "$db")
  check_dir /app/data
  if [ "$db_dir" != /app/data ]; then check_dir "$db_dir"; fi
  check_dir "$db_dir/logs"
  for file in "$db" "$db-wal" "$db-shm"; do
    if [ -e "$file" ] && ! { test -f "$file" && test -r "$file" && test -w "$file"; }; then
      echo "Database file is not readable and writable by node: $file" >&2
      exit 1
    fi
  done
  if [ "$1" = true ]; then
    check_dir /app/data/subsync
    lock=${SUBSYNC_LOCK_PATH:-/home/node/.config/subsync/.subsyncarr.lock}
    mkdir -p "$(dirname "$lock")"
    check_lock() {
      if [ -e "$1" ] && ! test -f "$1"; then
        echo "Invalid SubSync lock file: $1" >&2
        exit 1
      fi
      : >> "$1"
    }
    check_lock "$lock"
    assets=/app/data/subsync/assets
    check_dir "$assets"
    check_dir "$assets/speech"
    case "${SUBSYNC_SPEECH_ENGINE:-sphinx}" in
      vosk|whisper)
        check_dir "$assets/speech/$SUBSYNC_SPEECH_ENGINE"
        check_lock "$lock.$SUBSYNC_SPEECH_ENGINE"
        ;;
    esac
  fi
' sh "$subsync_enabled" || { echo "Application user cannot access required storage" >&2; exit 1; }

gosu node timeout 8 /opt/subsync/bin/python /app/dist/subsyncBridge.py --startup-report 2>/dev/null ||
  echo "Startup diagnostic could not complete" >&2

case "$subsync_enabled:${SUBSYNC_SPEECH_ENGINE:-sphinx}" in
  true:vosk|true:whisper)
    gosu node timeout 180 /opt/subsync/bin/python /app/dist/subsyncBridge.py --prepare-models \
      "${SUBSYNC_LOCK_PATH:-/home/node/.config/subsync/.subsyncarr.lock}" ||
      echo "SubSync model preparation failed at startup; a run can retry the download" >&2
    ;;
esac

exec gosu node "$@"
