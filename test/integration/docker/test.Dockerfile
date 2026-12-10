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
# `--ignore-scripts` keeps the image from trying to compile keytar and the other
# patched natives this image deliberately does not carry build tools for. node-pty
# is the exception: it publishes prebuilds only for darwin/win32, so on Linux it
# has to be compiled, and `back/src/runtime/connectors/local.js` requires it at
# load time — which is why the file-explorer suite died with
# "Failed to load native module: pty.node".
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 || npm install --omit=dev --ignore-scripts --no-audit --no-fund

# Build tools for that one module only, then drop the apt cache.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && npm rebuild node-pty \
 && apt-get purge -y --auto-remove python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_PATH=/deps/node_modules

# `NODE_PATH` is a CommonJS-only mechanism: `plugins/samba-file-explorer/backend/
# samba.js` is ESM and imports `@winlinux/smb2`, which ESM resolves by walking up
# from the importing file — /src/plugins/…, /src/node_modules (absent in a CI
# checkout, which is why this only failed there), then /node_modules. Point that
# last step at the dependency tree so ESM and CJS both see it.
RUN ln -s /deps/node_modules /node_modules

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
