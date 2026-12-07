# Disposable Git remote for the settings-sync integration suite (#303).
#
# node:22-slim supplies the runtime for the tiny CGI front end; Debian's git
# package ships git-http-backend (Alpine's does not). The repository lives in the
# container's writable layer: every run starts from an empty remote.
FROM node:22-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY git-http-server.js /srv/git-http-server.js
COPY git-entrypoint.sh /usr/local/bin/git-entrypoint.sh
RUN chmod +x /usr/local/bin/git-entrypoint.sh

EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/git-entrypoint.sh"]
