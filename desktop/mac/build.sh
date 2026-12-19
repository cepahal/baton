#!/usr/bin/env bash
# Build an unsigned Baton.app bundle on macOS with Node, pnpm, and Xcode Command Line Tools.
# Santaro and Keegan are separate downloads: they find Baton through the agentlink registry.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$ROOT"

pnpm build
pnpm build:mcp-app

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/baton-mac-package.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT

APP="$STAGE/Baton.app"
MACOS="$APP/Contents/MacOS"
RESOURCES="$APP/Contents/Resources"
mkdir -p "$MACOS" "$RESOURCES/runtime" "$RESOURCES/packages/daemon" "$RESOURCES/apps/web"

cp -R packages/daemon/dist "$RESOURCES/packages/daemon/"
cp packages/daemon/package.json "$RESOURCES/packages/daemon/"
cp -R apps/web/dist "$RESOURCES/apps/web/"
cp -R apps/web/dist-mcp "$RESOURCES/apps/web/"
cp desktop/README.md "$RESOURCES/README.md"

NODE_BIN="$(command -v node)"
cp "$NODE_BIN" "$RESOURCES/runtime/node"
chmod +x "$RESOURCES/runtime/node"

node desktop/copy-dependencies.mjs "$RESOURCES"
cp "$SCRIPT_DIR/Info.plist" "$APP/Contents/Info.plist"

swiftc -O \
  -framework AppKit \
  -framework WebKit \
  -o "$MACOS/Baton" \
  "$SCRIPT_DIR/Baton.swift"
chmod +x "$MACOS/Baton"

mkdir -p "$ROOT/dist"
rm -rf "$ROOT/dist/Baton.app"
cp -R "$APP" "$ROOT/dist/Baton.app"

echo "Packaged unsigned $ROOT/dist/Baton.app"
echo "Note: signing and notarization are not run automatically."
# Optional distribution steps (run manually with an Apple Developer ID certificate):
#   codesign --force --options runtime --timestamp --sign "Developer ID Application: <Your Name> (<TEAM_ID>)" \
#     "$ROOT/dist/Baton.app/Contents/Resources/runtime/node"
#   codesign --force --options runtime --timestamp --sign "Developer ID Application: <Your Name> (<TEAM_ID>)" \
#     "$ROOT/dist/Baton.app"
#   ditto -c -k --keepParent "$ROOT/dist/Baton.app" "$ROOT/dist/Baton-macos.zip"
#   xcrun notarytool submit "$ROOT/dist/Baton-macos.zip" --keychain-profile "baton-notary" --wait
#   xcrun stapler staple "$ROOT/dist/Baton.app"
