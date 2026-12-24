#!/bin/sh
# Builds Bunker.app: a Mac app with a window and a menu-bar item around the Bunker server.
#
#   mac/build.sh [folder]     the app is put in that folder; by default beside the code folder
#
# Needs Apple's command-line tools (xcode-select --install). Nothing is downloaded.
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MAC="$ROOT/mac"
OUT="${1:-$(dirname "$ROOT")}"
APP="$OUT/Bunker.app"
BUILD="$MAC/.build"

say() { printf '%s\n' "$*"; }

command -v xcrun >/dev/null 2>&1 && xcrun -f swiftc >/dev/null 2>&1 || {
  say "Building the Mac app needs Apple's command-line tools. Install them with: xcode-select --install"
  exit 1
}
SDK="$(xcrun --show-sdk-path)"
rm -rf "$BUILD"
mkdir -p "$BUILD"

say "Compiling…"
xcrun swiftc -O -swift-version 5 -target arm64-apple-macos14.0 -sdk "$SDK" -o "$BUILD/Bunker" "$MAC"/Sources/*.swift
xcrun swiftc -O -swift-version 5 -sdk "$SDK" -o "$BUILD/make-icon" "$MAC/icon.swift"
"$BUILD/make-icon" "$BUILD/Bunker.iconset"
iconutil -c icns -o "$BUILD/Bunker.icns" "$BUILD/Bunker.iconset"

# Put together beside the old app, then swapped in, so a failed build leaves the old one working.
NEW="$BUILD/Bunker.app"
mkdir -p "$NEW/Contents/MacOS" "$NEW/Contents/Resources"
cp "$BUILD/Bunker" "$NEW/Contents/MacOS/Bunker"
cp "$BUILD/Bunker.icns" "$NEW/Contents/Resources/Bunker.icns"
cp "$MAC/Info.plist" "$NEW/Contents/Info.plist"
# Where the code is, for an app that is later moved away from it (to Applications, say).
printf '%s\n' "$ROOT" >"$NEW/Contents/Resources/root.txt"
# Signed for this Mac only, with no developer identity: enough for macOS to run it and remember its permissions.
codesign --force --sign - "$NEW" >/dev/null 2>&1

mkdir -p "$OUT"
rm -rf "$APP"
mv "$NEW" "$APP"
rm -rf "$BUILD"
say "Built $APP"
say "Open it from the Finder, or with: open \"$APP\""
