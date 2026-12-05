#!/bin/sh
# Test-only RDP endpoint: real xrdp + xorgxrdp + PAM login (tester/tester),
# and a deterministic desktop (solid background + one big xterm).
set -eu

USER_NAME=tester
USER_PASS=tester

if ! id "$USER_NAME" >/dev/null 2>&1; then
  useradd -m -s /bin/bash "$USER_NAME"
fi
echo "$USER_NAME:$USER_PASS" | chpasswd

# A stable self-signed TLS certificate (xrdp requires one for TLS security).
if [ ! -f /etc/xrdp/key.pem ] || [ ! -f /etc/xrdp/cert.pem ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
    -keyout /etc/xrdp/key.pem -out /etc/xrdp/cert.pem \
    -subj "/CN=yaet-rdp" >/dev/null 2>&1
fi

# Accept both TLS and legacy RDP security: IronRDP negotiates, and NLA
# (CredSSP) is not implemented by xrdp 0.9.21.
sed -i 's/^security_layer=.*/security_layer=negotiate/' /etc/xrdp/xrdp.ini
sed -i 's/^crypt_level=.*/crypt_level=low/' /etc/xrdp/xrdp.ini

# Keep the session alive across short disconnects, allow more than one client.
sed -i 's/^MaxSessions=.*/MaxSessions=10/' /etc/xrdp/sesman.ini 2>/dev/null || true
sed -i 's/^KillDisconnected=.*/KillDisconnected=false/' /etc/xrdp/sesman.ini 2>/dev/null || true

# The window manager is deliberately trivial: a fixed picture the e2e test can
# sample (non-background pixel), never a screenshot comparison.
cat > /etc/xrdp/startwm.sh <<'WM'
#!/bin/sh
xsetroot -solid '#1f3a5f' || true
exec xterm -geometry 40x12+40+40 -fa 'DejaVu Sans Mono' -fs 28 \
  -bg '#1f3a5f' -fg '#ffffff' -e sh -c 'printf "YAET RDP\n"; sleep infinity'
WM
chmod 755 /etc/xrdp/startwm.sh

# The Xorg backend runs as the logged-in user; it needs a writable home.
mkdir -p /var/run/xrdp /var/run/xrdp/sockdir
chown xrdp:xrdp /var/run/xrdp /var/run/xrdp/sockdir 2>/dev/null || true

xrdp-sesman --nodaemon &
exec xrdp --nodaemon
