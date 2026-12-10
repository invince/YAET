#!/bin/sh
# ProFTPD bootstrap for the file-explorer integration harness (issue #282).
#
# The data dir is a shared volume so the test container can assert server-side
# effects by reading the same bytes directly (no "trust the return value").
set -eu

DATA_DIR="${YAET_IT_FTP_DATA:-/data/ftp}"
PASSIVE_MIN="${YAET_IT_FTP_PASSIVE_MIN:-30000}"
PASSIVE_MAX="${YAET_IT_FTP_PASSIVE_MAX:-30010}"

mkdir -p "$DATA_DIR" /run/proftpd /var/log/proftpd

if ! id tester >/dev/null 2>&1; then
  adduser --disabled-password --gecos "" --home "$DATA_DIR" tester
  printf 'tester\ntester\n' | passwd tester
fi
chown -R tester:tester "$DATA_DIR"

cat > /etc/proftpd/proftpd.conf <<CONF
ServerName "YAET integration"
ServerType standalone
DefaultServer on
Port 21
UseIPv6 off
RequireValidShell off
DefaultRoot ~
PassivePorts ${PASSIVE_MIN} ${PASSIVE_MAX}
AuthOrder mod_auth_unix.c
User proftpd
Group nogroup
TransferLog /var/log/proftpd/xferlog
SystemLog /var/log/proftpd/proftpd.log
CONF

exec proftpd --nodaemon -c /etc/proftpd/proftpd.conf
