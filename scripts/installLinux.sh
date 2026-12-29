#!/usr/bin/env bash
# Installs a patched Phoenix build as a desktop app on Linux.
# Usage: scripts/installLinux.sh [BUILD_DIR] [--hue DEG] [--icon FILE.png] [--uninstall]
set -euo pipefail

NAME="Discord Phoenix"
APP_ID="discord-phoenix"
WM_CLASS="com.discord.libdiscord"
DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
APP_DIR="$DATA/$APP_ID"
DESKTOP_FILE="$DATA/applications/$APP_ID.desktop"
ICON_PNG="$DATA/icons/hicolor/512x512/apps/$APP_ID.png"
ICON_SVG="$DATA/icons/hicolor/scalable/apps/$APP_ID.svg"
HUE=22
ICON_SRC=""
SOURCE=""
UNINSTALL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --uninstall) UNINSTALL=1 ;;
    --hue) HUE="${2:?--hue needs a number}"; shift ;;
    --icon) ICON_SRC="${2:?--icon needs a file}"; shift ;;
    -h|--help) sed -n '2,3p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "Unknown option: $1" >&2; exit 2 ;;
    *) SOURCE="$1" ;;
  esac
  shift
done

refresh_caches() {
  ! command -v update-desktop-database >/dev/null || update-desktop-database "$DATA/applications" 2>/dev/null || true
  ! command -v gtk-update-icon-cache >/dev/null || gtk-update-icon-cache -f -t "$DATA/icons/hicolor" 2>/dev/null || true
}

if [ "$UNINSTALL" = 1 ]; then
  rm -rf "$APP_DIR"
  rm -f "$DESKTOP_FILE" "$ICON_PNG" "$ICON_SVG"
  refresh_caches
  echo "Removed $NAME. Your login and settings in ~/.config/discord* were kept."
  exit 0
fi

if [ -z "$SOURCE" ]; then
  SOURCE="$(ls -dt ./discord-phoenix-*-linux-* "$HOME"/Downloads/discord-phoenix-*-linux-* 2>/dev/null | grep -v '\.zip$' | head -1 || true)"
  [ -n "$SOURCE" ] || { echo "No build found. Pass the folder that contains DiscordDevelopment." >&2; exit 1; }
fi
[ -d "$SOURCE" ] || { echo "Not a folder: $SOURCE" >&2; exit 1; }
SOURCE="$(cd "$SOURCE" && pwd)"
[ -x "$SOURCE/DiscordDevelopment" ] || { echo "$SOURCE has no DiscordDevelopment launcher." >&2; exit 1; }

if pgrep -f "$APP_DIR/bin/discord-phoenix" >/dev/null 2>&1; then
  echo "$NAME is running. Quit it first." >&2
  exit 1
fi

mkdir -p "$DATA" "$(dirname "$DESKTOP_FILE")" "$(dirname "$ICON_PNG")"
if [ "$SOURCE" != "$APP_DIR" ]; then
  STAGE="$(mktemp -d "$DATA/.$APP_ID.XXXXXX")"
  trap 'rm -rf "$STAGE"' EXIT
  cp -a "$SOURCE"/. "$STAGE"/
  rm -rf "$APP_DIR"
  mv "$STAGE" "$APP_DIR"
  trap - EXIT
fi

if [ -z "$ICON_SRC" ]; then
  for c in /snap/discord/current/meta/gui/icon.png /usr/share/discord/discord.png /opt/discord/discord.png \
           /var/lib/flatpak/app/com.discordapp.Discord/current/active/export/share/icons/hicolor/512x512/apps/com.discordapp.Discord.png; do
    [ -f "$c" ] && { ICON_SRC="$c"; break; }
  done
fi

if [ -f "$ICON_SRC" ]; then
  rm -f "$ICON_SVG"
  python3 -I - "$ICON_SRC" "$ICON_PNG" "$HUE" <<'PY' || { cp "$ICON_SRC" "$ICON_PNG"; echo "Pillow not found, using the untinted icon."; }
import colorsys, sys
from PIL import Image
src, dst, hue = sys.argv[1], sys.argv[2], float(sys.argv[3]) / 360
im = Image.open(src).convert("RGBA")
px = im.load()
for y in range(im.height):
    for x in range(im.width):
        r, g, b, a = px[x, y]
        h, s, v = colorsys.rgb_to_hsv(r / 255, g / 255, b / 255)
        if a and s >= 0.15:
            r, g, b = (int(c * 255) for c in colorsys.hsv_to_rgb(hue, min(1, s * 1.45), min(1, v * 1.02)))
            px[x, y] = (r, g, b, a)
im.save(dst)
PY
elif [ ! -f "$ICON_PNG" ]; then
  mkdir -p "$(dirname "$ICON_SVG")"
  cat > "$ICON_SVG" <<'SVG'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <circle cx="256" cy="256" r="256" fill="#F66613"/>
  <path fill="#fff" d="M136 150h240a28 28 0 0 1 28 28v132a28 28 0 0 1-28 28H250l-70 56v-56h-44a28 28 0 0 1-28-28V178a28 28 0 0 1 28-28z"/>
  <circle cx="206" cy="244" r="20" fill="#F66613"/>
  <circle cx="306" cy="244" r="20" fill="#F66613"/>
</svg>
SVG
fi

cat > "$DESKTOP_FILE" <<EOF
[Desktop Entry]
Name=$NAME
Comment=Discord Phoenix (patched build)
GenericName=Internet Messenger
Exec=$APP_DIR/DiscordDevelopment %U
Icon=$APP_ID
Terminal=false
Type=Application
Categories=Network;InstantMessaging;
StartupWMClass=$WM_CLASS
EOF

refresh_caches
echo "Installed $NAME to $APP_DIR. Open it from the app grid, then pin it from the dock."
