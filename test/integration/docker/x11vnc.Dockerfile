# Real RFB server for the VNC desktop integration suite (issue #285).
#
# Xvfb paints a fixed picture (solid background + one big text line) and
# x11vnc speaks the real RFB protocol on 5900. The spec drives the shipped
# WebSocket bridge against it, so the bytes on both directions are noVNC's
# actual peer, not a hand-written banner.
FROM debian:bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      xvfb \
      x11vnc \
      x11-utils \
      x11-xserver-utils \
      xterm \
      fonts-dejavu-core \
      netcat-openbsd \
 && rm -rf /var/lib/apt/lists/*

COPY x11vnc-entrypoint.sh /usr/local/bin/x11vnc-entrypoint.sh
RUN chmod 755 /usr/local/bin/x11vnc-entrypoint.sh

EXPOSE 5900
ENTRYPOINT ["/usr/local/bin/x11vnc-entrypoint.sh"]
