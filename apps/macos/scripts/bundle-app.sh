#!/bin/zsh
set -euo pipefail

ROOT="${0:A:h:h}"
REPO_ROOT="${ROOT:h:h}"
CONFIG="${1:-release}"
BUILD_DIR="$ROOT/.build/$CONFIG"
OUT_DIR="$ROOT/dist"
APP_BUNDLE="$OUT_DIR/Agent Loft.app"

echo "[bundle] building AgentLoftMac ($CONFIG)..."
swift build --package-path "$ROOT" -c "$CONFIG"

BIN="$BUILD_DIR/AgentLoftMac"
if [[ ! -x "$BIN" ]]; then
  echo "error: built binary not found at $BIN" >&2
  exit 1
fi

rm -rf "$APP_BUNDLE"
mkdir -p "$APP_BUNDLE/Contents/MacOS" "$APP_BUNDLE/Contents/Resources"
cp "$BIN" "$APP_BUNDLE/Contents/MacOS/AgentLoftMac"
cp "$ROOT/Resources/Info.plist" "$APP_BUNDLE/Contents/Info.plist"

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

codesign --force --sign - "$APP_BUNDLE"
echo "[bundle] ready: $APP_BUNDLE ($(du -sh "$APP_BUNDLE" | awk '{print $1}'))"
