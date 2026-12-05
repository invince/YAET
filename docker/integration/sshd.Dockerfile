# Real OpenSSH server for YAET's integration tests (issue #281).
#
# Deliberately NOT ssh2's own Server: only a real sshd proves KEX, password
# auth, PTY line discipline and the sftp subsystem behave the way the connector
# assumes. Fixed base tag, no `latest`.
FROM alpine:3.20

RUN apk add --no-cache openssh bash

# `tester`/`tester`: password auth is part of the matrix (PubkeyAuthentication
# stays on so later phases can add the public-key case without a rebuild).
# busybox `passwd` reads the two prompts from stdin; the resulting sha512-crypt
# hash in /etc/shadow is what sshd then verifies (asserted by the test run).
RUN adduser -D -h /home/tester -s /bin/bash tester \
 && printf 'tester\ntester\n' | passwd tester \
 && mkdir -p /keys /run/sshd /home/tester/.ssh \
 && chown -R tester:tester /home/tester

COPY sshd-entrypoint.sh /usr/local/bin/sshd-entrypoint.sh
RUN chmod +x /usr/local/bin/sshd-entrypoint.sh

EXPOSE 22
ENTRYPOINT ["/usr/local/bin/sshd-entrypoint.sh"]
