# Real xrdp server for the RDP desktop e2e suite (issue #285).
#
# xrdp + xorgxrdp gives a genuine RDP endpoint with a real PAM login; the
# session starts an xterm on a fixed background. The renderer's IronRDP client
# is the only part the container cannot exercise, hence e2e (manual).
FROM debian:bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      xrdp \
      xorgxrdp \
      xserver-xorg-core \
      xterm \
      xauth \
      dbus-x11 \
      x11-xserver-utils \
      fonts-dejavu-core \
      openssl \
      netcat-openbsd \
      procps \
 && rm -rf /var/lib/apt/lists/*

COPY xrdp-entrypoint.sh /usr/local/bin/xrdp-entrypoint.sh
RUN chmod 755 /usr/local/bin/xrdp-entrypoint.sh

EXPOSE 3389
ENTRYPOINT ["/usr/local/bin/xrdp-entrypoint.sh"]
