#!/bin/bash
# Keep service credentials out of image metadata and refuse to start without them.
set -euo pipefail
# Check that the host still has the same approved folders before running init.
if [[ $$ != 1 || ! -f /.dockerenv ]]; then
  echo '微信容器需要独立的进程命名空间，请关闭额外的 init。' >&2
  exit 1
fi
trap 'exit 0' TERM INT
source /opt/wxdesk-mounts.sh
if ! lease_valid || ! mounts_match /config /exchange; then
  echo '请检查工作台的存储授权和挂载路径。' >&2
  exit 75
fi
PUID=$(cat /run-wxdesk/uid)
PGID=$(cat /run-wxdesk/gid)
PASSWORD=$(cat /run-wxdesk/password)
if [[ ! $PUID =~ ^[1-9][0-9]*$ || ! $PGID =~ ^[1-9][0-9]*$ || ! $PASSWORD =~ ^[a-f0-9]{64}$ ]]; then
  echo "wxdesk: invalid package identity or internal credential" >&2
  exit 1
fi
# The published wrappers append insecure browser switches. Remove these
# defaults in the ephemeral container layer, never touch the user profile.
for wrapper in /opt/weixin/RadiumWMPF/runtime/WeChatAppEx /usr/bin/chromium; do
  [[ -f $wrapper && ! -L $wrapper ]] || exit 1
  head -c 2 "$wrapper" | grep -q '^#!' || exit 1
  sed -i 's/ --no-sandbox / /g; s/ --test-type / /g; s/ --password-store=basic / /g' "$wrapper"
  if grep -q -- '--no-sandbox' "$wrapper"; then exit 1; fi
done
# A per-account local socket. No imported credentials or root privileges.
(
  while true; do
    /usr/bin/env -i PATH=/usr/bin:/bin HOME=/config LC_ALL=C.UTF-8 \
      /usr/bin/setpriv --reuid="$PUID" --regid="$PGID" --clear-groups --no-new-privs \
      /usr/bin/python3 -I -S -B /opt/wxdesk-clipboard.py || true
    sleep 12
  done
) </dev/null >/dev/null 2>&1 &
# If the grant is revoked, stop the isolated init process gracefully.
# This script runs only as PID 1 inside the app's private PID namespace.
expected_profile=$profile_id
expected_exchange=$exchange_id
(
  while sleep 8; do
    if ! lease_valid || [[ $profile_id != "$expected_profile" || $exchange_id != "$expected_exchange" ]]; then
      echo '存储授权失效，正在停止微信。'
      kill -TERM 1
      exit 0
    fi
  done
) </dev/null &
export PUID PGID PASSWORD
exec /init
