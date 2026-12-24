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
# The image disables the generic open tools in init-selkies-config. Install
# only our narrow entry point after that step, before the desktop starts.
# This changes the ephemeral container layer, never the user's profile.
rc=/etc/s6-overlay/s6-rc.d
openbin=/opt/wxdesk-open-bin
[[ -f $rc/init-selkies-config/up && -d $rc/init-video/dependencies.d ]] || exit 1
[[ $HARDEN_DESKTOP == true && $DISABLE_OPEN_TOOLS == true ]] || exit 1
mkdir -p "$openbin" "$rc/init-wxdesk-open/dependencies.d"
cat > "$openbin/xdg-open" <<'ENTRY'
#!/bin/sh
exec /usr/bin/python3 -I -S -B /opt/wxdesk-open.py --open "$@"
ENTRY
chmod 0755 "$openbin/xdg-open"
printf 'oneshot\n' > "$rc/init-wxdesk-open/type"
printf '/usr/bin/install -m 0755 /opt/wxdesk-open-bin/xdg-open /usr/bin/xdg-open\n' > "$rc/init-wxdesk-open/up"
: > "$rc/init-wxdesk-open/dependencies.d/init-selkies-config"
: > "$rc/init-video/dependencies.d/init-wxdesk-open"
: > "$rc/user/contents.d/init-wxdesk-open"

# GIO may bypass xdg-open. Register only file MIME types and a single local
# filename argument, without adding any scheme, directory or executable handler.
types=(
  application/pdf application/msword application/vnd.ms-excel application/vnd.ms-powerpoint
  application/vnd.openxmlformats-officedocument.{wordprocessingml.document,spreadsheetml.sheet,presentationml.presentation}
  application/vnd.oasis.opendocument.{text,spreadsheet,presentation} text/plain text/csv application/rtf
  image/{png,jpeg,webp,gif,heic,heif,tiff,bmp} video/{mp4,x-m4v,quicktime,x-msvideo,x-matroska,webm}
  audio/{mpeg,x-wav,wav,mp4,x-m4a,flac} application/{zip,vnd.rar,x-rar,x-7z-compressed,x-tar,gzip,x-bzip,x-xz}
)
{
  printf '[Desktop Entry]\nType=Application\nName=WxDesk Attachment\nNoDisplay=true\nTerminal=false\n'
  printf 'Exec=/opt/wxdesk-open-bin/xdg-open %%f\nMimeType='
  printf '%s;' "${types[@]}"
  printf '\n'
} > /usr/share/applications/wxdesk-open.desktop
{
  for group in 'Default Applications' 'Added Associations'; do
    printf '[%s]\n' "$group"
    printf '%s=wxdesk-open.desktop;\n' "${types[@]}"
  done
} > "$openbin/mimeapps.list"
export XDG_CONFIG_DIRS="$openbin:${XDG_CONFIG_DIRS:-/etc/xdg}"

# Independent, per-account local sockets. No imported credentials or root privileges.
for helper in /opt/wxdesk-clipboard.py /opt/wxdesk-open.py; do
  (
    while true; do
      /usr/bin/env -i PATH=/usr/bin:/bin HOME=/config LC_ALL=C.UTF-8 \
        /usr/bin/setpriv --reuid="$PUID" --regid="$PGID" --clear-groups --no-new-privs \
        /usr/bin/python3 -I -S -B "$helper" || true
      sleep 12
    done
  ) </dev/null >/dev/null 2>&1 &
done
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
