#!/bin/sh
# Disposable Git remote for the settings-sync integration suite (#303).
#
# One bare repository, reachable over smart HTTP with Basic auth. The repo is
# created on first start; `down -v` is not needed because nothing is persisted
# outside the container's writable layer.
set -eu

GIT_ROOT="${YAET_IT_GIT_ROOT:-/srv/git}"
GIT_REPO="${YAET_IT_GIT_REPO:-repo.git}"

mkdir -p "$GIT_ROOT"
if [ ! -d "$GIT_ROOT/$GIT_REPO" ]; then
  git init --bare --initial-branch=main "$GIT_ROOT/$GIT_REPO"
fi

# A bare repo refuses pushes over HTTP unless receive-pack is enabled.
git --git-dir="$GIT_ROOT/$GIT_REPO" config http.receivepack true

exec node /srv/git-http-server.js
