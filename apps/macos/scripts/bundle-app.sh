#!/bin/zsh
# Agent Loft macOS 原生客户端打包脚本（Apple Silicon arm64 专版，最低 macOS 14.0）
# 用法：
#   zsh apps/macos/scripts/bundle-app.sh [release|debug] [--dmg]
set -euo pipefail

ROOT="${0:A:h:h}"
REPO_ROOT="${ROOT:h:h}"
CONFIG="${1:-release}"
MAKE_DMG="${2:-}"
OUT_DIR="$ROOT/dist"
APP_BUNDLE="$OUT_DIR/Agent Loft.app"
PLIST_VERSION=$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$ROOT/Resources/Info.plist" 2>/dev/null || echo "0.1.0")
VERSION="${APP_VERSION:-$PLIST_VERSION}"

rm -rf "$APP_BUNDLE"
mkdir -p "$APP_BUNDLE/Contents/MacOS" "$APP_BUNDLE/Contents/Resources"

echo "[bundle] building AgentLoftMac ($CONFIG, arm64)..."
swift build --package-path "$ROOT" -c "$CONFIG" --arch arm64
BIN_DIR="$(swift build --package-path "$ROOT" -c "$CONFIG" --arch arm64 --show-bin-path)"
BIN="$BIN_DIR/AgentLoftMac"

if [[ ! -x "$BIN" ]]; then
  echo "error: built binary not found at $BIN" >&2
  exit 1
fi

cp "$BIN" "$APP_BUNDLE/Contents/MacOS/AgentLoftMac"
if [[ "$CONFIG" == "release" ]] && command -v strip >/dev/null 2>&1; then
  strip -x "$APP_BUNDLE/Contents/MacOS/AgentLoftMac" || true
fi
cp "$ROOT/Resources/Info.plist" "$APP_BUNDLE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $VERSION" "$APP_BUNDLE/Contents/Info.plist" >/dev/null 2>&1 || true

ICON_SRC="$REPO_ROOT/desktop/build/icon.png"
if [[ -f "$ICON_SRC" ]] && command -v iconutil >/dev/null 2>&1; then
  ICONSET=$(mktemp -d)/AppIcon.iconset
  mkdir -p "$ICONSET"
  for size in 16 32 128 256 512; do
    sips -z $size $size "$ICON_SRC" --out "$ICONSET/icon_${size}x${size}.png" >/dev/null
    sips -z $((size * 2)) $((size * 2)) "$ICON_SRC" --out "$ICONSET/icon_${size}x${size}@2x.png" >/dev/null
  done
  iconutil -c icns "$ICONSET" -o "$APP_BUNDLE/Contents/Resources/AppIcon.icns"
  rm -rf "${ICONSET:h}"
fi

# 同步编译并内置 Apple Silicon 原生 Agent Loft Bridge.app（日历/通讯录/提醒/备忘录/邮件/相册）
BRIDGE_DIR="$REPO_ROOT/desktop/bridge"
if [[ -d "$BRIDGE_DIR/Sources" ]]; then
  BRIDGE_APP="$APP_BUNDLE/Contents/Resources/Agent Loft Bridge.app"
  mkdir -p "$BRIDGE_APP/Contents/MacOS" "$BRIDGE_APP/Contents/Resources"
  swiftc -O -swift-version 5 -target arm64-apple-macos14.0 "$BRIDGE_DIR"/Sources/*.swift -o "$BRIDGE_APP/Contents/MacOS/agent-loft-apple"
  if [[ "$CONFIG" == "release" ]] && command -v strip >/dev/null 2>&1; then
    strip -x "$BRIDGE_APP/Contents/MacOS/agent-loft-apple" || true
  fi
  cp "$BRIDGE_DIR/Info.plist" "$BRIDGE_APP/Contents/Info.plist"
  cp "$BRIDGE_DIR/Resources/notes.js" "$BRIDGE_DIR/Resources/mail.js" "$BRIDGE_APP/Contents/Resources/"
  if [[ -f "$APP_BUNDLE/Contents/Resources/AppIcon.icns" ]]; then
    cp "$APP_BUNDLE/Contents/Resources/AppIcon.icns" "$BRIDGE_APP/Contents/Resources/icon.icns"
  fi
  codesign --force --sign - "$BRIDGE_APP"
fi

codesign --force --sign - "$APP_BUNDLE"
echo "[bundle] arch: $(lipo -info "$APP_BUNDLE/Contents/MacOS/AgentLoftMac")"
echo "[bundle] ready: $APP_BUNDLE ($(du -sh "$APP_BUNDLE" | awk '{print $1}'))"

if [[ "$MAKE_DMG" == "--dmg" ]]; then
  ZIP_OUT="$OUT_DIR/Agent-Loft-${VERSION}-arm64.zip"
  DMG_OUT="$OUT_DIR/Agent-Loft-${VERSION}-arm64.dmg"
  rm -f "$ZIP_OUT" "$DMG_OUT"
  ditto -c -k --sequesterRsrc --keepParent "$APP_BUNDLE" "$ZIP_OUT"

  STAGE=$(mktemp -d)
  cp -R "$APP_BUNDLE" "$STAGE/Agent Loft.app"
  ln -s /Applications "$STAGE/Applications"
  hdiutil create -volname "Agent Loft ${VERSION}" -srcfolder "$STAGE" -ov -format UDZO "$DMG_OUT" >/dev/null
  rm -rf "$STAGE"

  echo "[bundle] zip: $ZIP_OUT ($(du -sh "$ZIP_OUT" | awk '{print $1}'))"
  echo "[bundle] dmg: $DMG_OUT ($(du -sh "$DMG_OUT" | awk '{print $1}'))"
  shasum -a 256 "$ZIP_OUT" "$DMG_OUT"
fi
