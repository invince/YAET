# Real Samba for YAET's file-explorer integration tests (issue #282).
# Fixed base tag, no `latest`; Alpine keeps it multi-arch (ARM64 host).
FROM alpine:3.20

RUN apk add --no-cache samba samba-client

COPY samba-entrypoint.sh /usr/local/bin/samba-entrypoint.sh
RUN chmod +x /usr/local/bin/samba-entrypoint.sh

EXPOSE 445
ENTRYPOINT ["/usr/local/bin/samba-entrypoint.sh"]
