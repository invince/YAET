#!/bin/sh
# Samba bootstrap for the file-explorer integration harness (issue #282).
#
# Two shares on one volume: `ro` (read-only) and `rw` (writable). The test
# container mounts the same volume, so it can assert server-side effects.
set -eu

DATA_DIR="${YAET_IT_SMB_DATA:-/data/smb}"

mkdir -p "$DATA_DIR/ro" "$DATA_DIR/rw" /var/log/samba /run/samba /var/lib/samba/private

if ! id tester >/dev/null 2>&1; then
  adduser -D -s /bin/sh tester
fi
# -s = read the password from stdin (twice).
printf 'tester\ntester\n' | smbpasswd -a -s tester

chown -R tester:tester "$DATA_DIR/rw"
chown -R root:root "$DATA_DIR/ro"
chmod 755 "$DATA_DIR/ro"

cat > /etc/samba/smb.conf <<'CONF'
[global]
  workgroup = WORKGROUP
  server string = YAET integration
  security = user
  map to guest = Bad User
  passdb backend = tdbsam
  load printers = no
  printing = bsd
  printcap name = /dev/null
  disable spoolss = yes
  log file = /var/log/samba/log.%m
  max log size = 1000

[ro]
  path = /data/smb/ro
  read only = yes
  valid users = tester

[rw]
  path = /data/smb/rw
  read only = no
  valid users = tester
CONF

exec smbd -F --no-process-group
