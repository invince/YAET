# Test runner image for YAET's integration tests (issue #281).
#
# The repo is mounted read-only at /src, so its node_modules may be missing or
# unwritable — ssh2 is installed OUTSIDE the repo and reached through NODE_PATH
# (normal resolution still prefers /src/node_modules/ssh2 when it exists).
FROM node:22-slim

WORKDIR /deps
RUN npm install --no-save --omit=optional ssh2@1.17.0

ENV NODE_PATH=/deps/node_modules

WORKDIR /src
CMD ["node", "--test", "--test-reporter=spec", \
     "plugins/ssh-terminal/backend/ssh.connector.integration.spec.js", \
     "plugins/telnet-terminal/backend/telnet.connector.integration.spec.js", \
     "back/src/runtime/tools/fileExplorer.integration.spec.js"]
