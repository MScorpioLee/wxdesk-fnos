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
mkdir -p "$tmp/Probe.app/Contents/MacOS"
cp macos/Info.plist "$tmp/Probe.app/Contents/Info.plist"
plutil -replace CFBundleIdentifier -string local.wxdesk.fixture "$tmp/Probe.app/Contents/Info.plist"
xcrun swiftc "${flags[@]}" -D WXDESK_SMOKE macos/*.swift tests/Smoke.swift -o "$tmp/Probe.app/Contents/MacOS/WxDesk"
codesign --force --sign - --timestamp=none "$tmp/Probe.app"
node tests/mac-fixture.mjs "$tmp/config.json" &
fixture=$!
for ((i=0;i<120;i++)); do [[ -s $tmp/config.json ]] && break; sleep 0.1; done
[[ -s $tmp/config.json ]]
rc=0
"$tmp/Probe.app/Contents/MacOS/WxDesk" "$tmp" || rc=$?
if [[ -n ${WXDESK_PREVIEW-} && -f $tmp/entry.png ]];then cp "$tmp/entry.png" "$WXDESK_PREVIEW";fi
exit "$rc"
