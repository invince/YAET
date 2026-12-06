#!/bin/sh
# busybox telnetd bootstrap for the integration harness (issue #283).
#
# -F keeps it in the foreground (PID 1), -l /bin/login runs a real login so the
# connector's login/password prompt handling is exercised instead of a bare
# shell.
set -eu

exec telnetd -F -l /bin/login -p 23
