#!/bin/sh
# sshd bootstrap for the integration harness (issue #281).
#
# The pinned-host-key tests need to know the key this container actually
# presents, so the ed25519 pair is published on a shared volume that the test
# container mounts read-only at /keys.
set -eu

KEYS_DIR="${YAET_IT_KEYS_DIR:-/keys}"

ssh-keygen -A >/dev/null

# One algorithm only: without this OpenSSH offers rsa/ecdsa/ed25519 and the
# negotiated result would decide which key the test has to pin.
find /etc/ssh -name 'ssh_host_*' ! -name '*ed25519*' -delete

mkdir -p "$KEYS_DIR" /run/sshd /authkeys
# StrictModes (on by default) refuses any authorized-keys path that group/other
# can write to, so keep the shared volume root-owned and 755.
chmod 755 /authkeys
cp /etc/ssh/ssh_host_ed25519_key "$KEYS_DIR/ssh_host_ed25519_key"
cp /etc/ssh/ssh_host_ed25519_key.pub "$KEYS_DIR/ssh_host_ed25519_key.pub"
chmod 644 "$KEYS_DIR/ssh_host_ed25519_key.pub"

# Written here (not baked into the image) so the sshd config and the key
# material can never drift apart across rebuilds.
cat > /etc/ssh/sshd_config.integration <<'SSHDCONFIG'
Port 22
ListenAddress 0.0.0.0
HostKey /etc/ssh/ssh_host_ed25519_key
PasswordAuthentication yes
PermitEmptyPasswords no
PubkeyAuthentication yes
# The second path is the shared volume the tests write their generated client
# key into (ssh-keygen format, one line per key). sshd opens this file per
# authentication attempt, so a key installed after boot is picked up without a
# restart — which is what keeps the publickey test free of container churn.
AuthorizedKeysFile .ssh/authorized_keys /authkeys/%u
PermitRootLogin no
PrintMotd no
AcceptEnv LANG LC_*
ClientAliveInterval 30
ClientAliveCountMax 20
Subsystem sftp /usr/lib/ssh/sftp-server
SSHDCONFIG

exec /usr/sbin/sshd -D -e -f /etc/ssh/sshd_config.integration
