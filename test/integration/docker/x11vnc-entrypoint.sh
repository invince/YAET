#!/bin/sh
# Fixed, deterministic picture for the VNC pixel/relay spec:
#   solid background + one large text line, then the real RFB server.
set -eu

export DISPLAY=:99

Xvfb :99 -screen 0 1024x768x24 -nolisten tcp &

# Wait for the X server instead of a blind sleep.
i=0
until xdpyinfo -display :99 >/dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -gt 100 ] && { echo "Xvfb did not start" >&2; exit 1; }
  sleep 0.1
done

xsetroot -solid '#1f3a5f' || true

# `-fa`/`-fs` need an Xft font; fonts-dejavu-core guarantees one exists.
xterm \
  -geometry 30x10+60+120 \
  -fa 'DejaVu Sans Mono' -fs 40 \
  -bg '#1f3a5f' -fg '#ffffff' \
  -e sh -c 'printf "YAET VNC\n"; sleep infinity' &

# -forever: survive a client disconnect (the spec reconnects across cases)
# -shared:  allow more than one client at a time
# -nopw:    test-only, no authentication
exec x11vnc \
  -display :99 \
  -forever \
  -shared \
  -nopw \
  -rfbport 5900 \
  -listen 0.0.0.0 \
  -noxdamage
