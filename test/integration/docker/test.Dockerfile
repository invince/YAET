# Test runner image for YAET's integration tests (#281).
#
# The repo is mounted read-only at /src, so it may have NO node_modules at all
# (a fresh clone, and every CI checkout). The production dependency tree is
# therefore installed here, outside the repo, and reached through NODE_PATH.
#
# Why the whole tree and not just ssh2: the specs require the real runtime and
# plugin code, which pulls crypto-js, lodash and the three explorer libraries
# (basic-ftp, v9u-smb2, ssh2-sftp-client) transitively. Installing a
# hand-listed subset breaks the moment a new transitive import appears, and the
# failure only shows up where node_modules is absent (CI) — a developer machine
# passes because its own node_modules happens to be mounted at /src.
#
# --ignore-scripts: lifecycle scripts (patch-package, native bindings) are only
# needed to run the app and require build tools this image deliberately omits;
# the integration specs never touch keytar or the patched modules.
FROM node:22-slim

# The settings-sync suite (#303) drives the production CloudService, which
# shells out to `git`; the spec also clones the remote to inspect the commit.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 || npm install --omit=dev --ignore-scripts --no-audit --no-fund

ENV NODE_PATH=/deps/node_modules

WORKDIR /src
CMD ["node", "--test", "--test-reporter=spec", \
     "test/integration/ssh/ssh.connector.integration.spec.js", \
     "test/integration/telnet/telnet.connector.integration.spec.js", \
     "test/integration/files/fileExplorer.integration.spec.js", \
     "test/integration/vnc/vnc.desktop.integration.spec.js", \
     "test/integration/rdp/rdp.proxy.integration.spec.js", \
     "test/integration/cloud/cloudSync.integration.spec.js", \
     "test/integration/ops/customCommand.integration.spec.js", \
     "test/integration/protocol/agentStdio.integration.spec.js"]
