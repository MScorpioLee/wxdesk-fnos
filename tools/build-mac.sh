#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d /tmp/wxdesk-mac-build.XXXXXXXX)
trap 'rm -rf -- "$tmp"' EXIT
pkg=微信工作台.app
app="$tmp/$pkg"
icon="$tmp/AppIcon.iconset"
mkdir -p "$icon" "$app/Contents/"{MacOS,Resources} dist
cp macos/Info.plist "$app/Contents/Info.plist"
cp fpk/app/gateway/site/display.js "$app/Contents/Resources/display.js"
for points in 16 32 128 256 512; do
    for scale in 1 2; do
        suffix=''
        if ((scale==2)); then suffix='@2x'; fi
        sips -Z "$((points*scale))" fpk/app/ui/images/icon_256.png --out "$icon/icon_${points}x${points}${suffix}.png" >/dev/null
    done
done
iconutil -c icns "$icon" -o "$app/Contents/Resources/AppIcon.icns"
xcrun swiftc -swift-version 5 -j 1 -target arm64-apple-macosx13.0 -Osize -warnings-as-errors macos/*.swift -o "$app/Contents/MacOS/WxDesk"
plutil -lint "$app/Contents/Info.plist" macos/Sandbox.plist
codesign --force --sign - --options runtime --timestamp=none --entitlements macos/Sandbox.plist "$app"
codesign --verify --deep --strict "$app"
if [[ -e dist/$pkg ]]; then
    test "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "dist/$pkg/Contents/Info.plist")" = local.wxdesk.mac
    mv "dist/$pkg" "$tmp/previous.app"
fi
mv "$app" "dist/$pkg"
cd dist
version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$pkg/Contents/Info.plist")
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
archive=wxdesk-mac-arm64-$version.zip
ditto -c -k --keepParent --norsrc "$pkg" "$tmp/$archive"
mv "$tmp/$archive" "$archive"
shasum -a 256 "$archive" > "$archive.sha256"
shasum -a 256 -c "$archive.sha256"
