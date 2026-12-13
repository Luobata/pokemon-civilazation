#!/usr/bin/env bash
# Timer input is an operator-approved offline bundle. Never build or run code from a moving checkout.
set -euo pipefail
. "${POKEMON_CIV_PREVIEW_ENV:-$HOME/.config/pokemon-civ-preview/env}"
case "${1:-}" in ""|--no-restart) ;; *) echo "usage: update.sh [--no-restart]" >&2; exit 2 ;; esac
if [ -n "${POKEMON_CIV_PREVIEW_ENV:-}" ]; then
  : "${PREVIEW_UNIT:?custom environments require their own unit}"
  [ "$PREVIEW_UNIT" != pokemon-civ-preview ] || exit 2
fi
exec 9>"$PREVIEW_DATA/.update.lock"
flock -n 9 || exit 0
branch=${PREVIEW_BRANCH:-main}
ticket=$PREVIEW_DATA/inbox/approval.json
[ -s "$ticket" ] || { echo "no release approval" >&2; exit 1; }
# Resolve exactly this remote branch. An offline remote or a leading local commit never authorizes an update.
git -C "$PREVIEW_WORKTREE" check-ref-format "refs/heads/$branch"
ref=$(timeout 90 git -C "$PREVIEW_WORKTREE" ls-remote --exit-code --refs origin "refs/heads/$branch")
target=${ref%%[[:space:]]*}
old=$(readlink -e "$PREVIEW_DATA/current")
result=$("$PREVIEW_NODE" "$PREVIEW_DATA/bin/release.mjs" update "$PREVIEW_DATA" "$ticket" "$target" "$branch")
echo "$result"
if [ "$result" = unchanged ] || [ "${1:-}" = --no-restart ]; then exit 0; fi
service=${PREVIEW_UNIT:-pokemon-civ-preview}.service
host=$PREVIEW_HOST
[ "$host" != 0.0.0.0 ] || host=127.0.0.1
if systemctl --user restart "$service"; then
  for _ in $(seq 1 40); do
    if curl --noproxy '*' -fsS "http://$host:$PREVIEW_PORT/healthz" 2>/dev/null |
      "$PREVIEW_NODE" -e 'const r=JSON.parse(require("node:fs").readFileSync(0)); process.exit(r.ok && r.commit===process.argv[1] && r.build?.commit===r.commit ? 0 : 1)' "$target" 2>/dev/null; then
      exit 0
    fi
    sleep 0.5
  done
fi
# run.sh pins a real path, so existing requests never mix the old API and new static files.
ln -s "$old" "$PREVIEW_DATA/.recover-$$"
mv -T "$PREVIEW_DATA/.recover-$$" "$PREVIEW_DATA/current"
systemctl --user restart "$service"
echo "activation failed, restored previous release" >&2
exit 1
