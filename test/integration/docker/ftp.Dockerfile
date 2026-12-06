# Real FTP server for YAET's file-explorer integration tests (issue #282).
# Fixed base tag, no `latest`. ProFTPD because the Alpine vsftpd build
# segfaults (exit 139) under rapid connect/close churn from the tool layer.
FROM debian:bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends proftpd-core \
 && rm -rf /var/lib/apt/lists/*

COPY ftp-entrypoint.sh /usr/local/bin/ftp-entrypoint.sh
RUN chmod +x /usr/local/bin/ftp-entrypoint.sh

# 21 = control; 30000-30010 = fixed passive data range.
EXPOSE 21 30000-30010
ENTRYPOINT ["/usr/local/bin/ftp-entrypoint.sh"]
