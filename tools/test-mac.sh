#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d /tmp/wxd-probe.XXXXXXXX)
fixture=''
cleanup_fixture(){
    if [[ -n $fixture ]];then kill -TERM "$fixture" 2>/dev/null || true; wait "$fixture" 2>/dev/null || true;fi
    rm -rf -- "$tmp"
}
trap cleanup_fixture EXIT
flags=(-swift-version 5 -j 1 -target arm64-apple-macosx13.0 -warnings-as-errors)
xcrun swiftc "${flags[@]}" macos/Endpoint.swift tests/EndpointTests.swift -o "$tmp/addresses"
"$tmp/addresses"
xcrun swiftc "${flags[@]}" macos/ClipboardImage.swift tests/ClipboardImageTests.swift -o "$tmp/clipimages"
"$tmp/clipimages"
xcrun swiftc "${flags[@]}" -D WXDESK_MOUNT_TEST macos/MountedAttachments.swift tests/MountedAttachmentTests.swift -o "$tmp/mounted"
"$tmp/mounted"
xcrun swiftc "${flags[@]}" -D WXDESK_MOUNT_TEST macos/Endpoint.swift macos/AutoMount.swift tests/AutoMountTests.swift -o "$tmp/automount"
"$tmp/automount"
mkdir -p "$tmp/Device.app/Contents/MacOS"
cp macos/Info.plist "$tmp/Device.app/Contents/Info.plist"
plutil -replace CFBundleIdentifier -string local.wxdesk.devicefixture "$tmp/Device.app/Contents/Info.plist"
xcrun swiftc "${flags[@]}" macos/Endpoint.swift macos/Pairing.swift macos/DeviceTrust.swift tests/MacDeviceTests.swift -o "$tmp/Device.app/Contents/MacOS/WxDesk"
codesign --force --sign - --options runtime --timestamp=none --entitlements macos/Sandbox.plist "$tmp/Device.app"
"$tmp/Device.app/Contents/MacOS/WxDesk"
mkdir -p "$tmp/Probe.app/Contents/"{MacOS,Resources}
cp macos/Info.plist "$tmp/Probe.app/Contents/Info.plist"
cp fpk/app/gateway/site/display.js "$tmp/Probe.app/Contents/Resources/display.js"
plutil -replace CFBundleIdentifier -string local.wxdesk.fixture "$tmp/Probe.app/Contents/Info.plist"
xcrun swiftc "${flags[@]}" -D WXDESK_SMOKE macos/*.swift tests/Smoke.swift -o "$tmp/Probe.app/Contents/MacOS/WxDesk"
codesign --force --sign - --timestamp=none "$tmp/Probe.app"
node tests/mac-fixture.mjs "$tmp/config.json" &
fixture=$!
for ((i=0;i<120;i++)); do [[ -s $tmp/config.json ]] && break; sleep 0.1; done
[[ -s $tmp/config.json ]]
rc=0
server=$(plutil -extract url raw -o - "$tmp/config.json")
"$tmp/Probe.app/Contents/MacOS/WxDesk" "$tmp" -server "$server" || rc=$?
if [[ -n ${WXDESK_PREVIEW-} && -f $tmp/entry.png ]];then cp "$tmp/entry.png" "$WXDESK_PREVIEW";fi
exit "$rc"
