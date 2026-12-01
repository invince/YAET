#!/bin/bash
#
# macOS installer for YetAnotherElectronTerm.
#
#   curl -sSL https://raw.githubusercontent.com/invince/YAET/master/install-macos.sh | bash
#
# Downloads the latest .dmg from GitHub releases, copies the .app into
# /Applications (or ~/Applications when not writable), clears the quarantine
# flag, and installs a `yaet` headless CLI shim.

set -euo pipefail

REPO="invince/YAET-RELEASE"
APP_NAME="YetAnotherElectronTerm"

RED='\033[0;31m'
GREEN='\033[0;32m'
BLUE='\033[0;34m'
YELLOW='\033[0;33m'
NC='\033[0m'

echo -e "${BLUE}Starting installation of $APP_NAME...${NC}"

if [ "$(uname -s)" != "Darwin" ]; then
  echo -e "${RED}Error: this installer is for macOS only. Use install.sh on Linux.${NC}"
  exit 1
fi

for dep in curl hdiutil; do
  if ! command -v "$dep" >/dev/null 2>&1; then
    echo -e "${RED}Error: required command '$dep' not found.${NC}"
    exit 1
  fi
done

ARCH="$(uname -m)"   # arm64 or x86_64

echo "Fetching latest release information from GitHub..."
RELEASE_JSON="$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest")"
if echo "$RELEASE_JSON" | grep -q '"message": *"Not Found"'; then
  echo -e "${RED}Error: no releases found for $REPO.${NC}"
  exit 1
fi
TAG="$(echo "$RELEASE_JSON" | grep -m 1 '"tag_name":' | sed -E 's/.*"([^"]+)".*/\1/' || true)"
if [ -z "$TAG" ]; then
  echo -e "${RED}Error: could not determine the latest release tag.${NC}"
  exit 1
fi

# Pick the .dmg matching this CPU. The `"` after .dmg excludes .dmg.blockmap.
if [ "$ARCH" = "arm64" ]; then
  DMG_URL="$(echo "$RELEASE_JSON" | grep 'browser_download_url' | grep -i '\.dmg"' | grep -i 'arm64' | cut -d '"' -f 4 | head -n 1 || true)"
else
  DMG_URL="$(echo "$RELEASE_JSON" | grep 'browser_download_url' | grep -i '\.dmg"' | grep -vi 'arm64' | cut -d '"' -f 4 | head -n 1 || true)"
fi

if [ -z "$DMG_URL" ]; then
  echo -e "${RED}Error: no .dmg for '$ARCH' in release $TAG.${NC}"
  echo -e "Available releases: https://github.com/$REPO/releases"
  exit 1
fi

TMPDIR="$(mktemp -d)"
DMG="$TMPDIR/$APP_NAME.dmg"
MOUNT="$TMPDIR/mnt"
mkdir -p "$MOUNT"

cleanup() {
  hdiutil detach "$MOUNT" -quiet >/dev/null 2>&1 || true
  rm -rf "$TMPDIR"
}
trap cleanup EXIT

echo -e "${BLUE}Downloading $APP_NAME $TAG ($ARCH)...${NC}"
curl -fL "$DMG_URL" -o "$DMG"

echo "Mounting disk image..."
hdiutil attach "$DMG" -nobrowse -quiet -mountpoint "$MOUNT"
SRC_APP=""
for app in "$MOUNT"/*.app; do
  if [ -d "$app" ]; then SRC_APP="$app"; break; fi
done
if [ -z "$SRC_APP" ]; then
  echo -e "${RED}Error: no .app found inside the disk image.${NC}"
  exit 1
fi

if [ -w /Applications ]; then
  DEST_DIR="/Applications"
else
  DEST_DIR="$HOME/Applications"
  mkdir -p "$DEST_DIR"
fi

echo "Installing to $DEST_DIR ..."
rm -rf "$DEST_DIR/$APP_NAME.app"
cp -R "$SRC_APP" "$DEST_DIR/$APP_NAME.app"

# The build is not notarized, so a downloaded copy is quarantined and macOS
# would refuse to launch it. Clearing the attribute lets it open normally.
xattr -dr com.apple.quarantine "$DEST_DIR/$APP_NAME.app" 2>/dev/null || true

APP_BIN="$DEST_DIR/$APP_NAME.app/Contents/MacOS/$APP_NAME"
if [ ! -x "$APP_BIN" ]; then
  echo -e "${RED}Error: executable not found at $APP_BIN.${NC}"
  exit 1
fi

# Headless CLI shim. Prefer /usr/local/bin (present with Homebrew); otherwise
# fall back to ~/.local/bin without sudo.
if mkdir -p /usr/local/bin 2>/dev/null && [ -w /usr/local/bin ]; then
  SHIM_DIR="/usr/local/bin"
else
  SHIM_DIR="$HOME/.local/bin"
  mkdir -p "$SHIM_DIR"
fi

cat > "$SHIM_DIR/yaet" <<EOF
#!/bin/sh
# yaet - headless CLI shim for YetAnotherElectronTerm (macOS).
exec "$APP_BIN" "\$@"
EOF
chmod +x "$SHIM_DIR/yaet"

echo -e "${GREEN}Installation complete!${NC}"
echo -e "Launch: ${BLUE}$DEST_DIR/$APP_NAME.app${NC}"
echo -e "CLI:    ${BLUE}$SHIM_DIR/yaet${NC} (e.g. yaet --mcp)"

case ":$PATH:" in
  *":$SHIM_DIR:"*) ;;
  *) echo -e "${YELLOW}Note: $SHIM_DIR is not on your PATH - add it to use 'yaet'.${NC}" ;;
esac
