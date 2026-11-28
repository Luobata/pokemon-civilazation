#!/usr/bin/env bash
# pokemon-civ-preview-update.service (timer, every 2 min; docs/tech/android-client.md): move the preview worktree
# to the newest $PREVIEW_BRANCH, build it, swap the served build atomically and restart the server.
#
#   update.sh               # as the timer runs it
#   update.sh --no-restart  # build only (install.sh, before the first start)
#   update.sh --force       # rebuild even when the commit did not change
#
# A failed build keeps serving the previous one. The worktree is never overwritten when somebody edited it.
set -euo pipefail
. "${POKEMON_CIV_PREVIEW_ENV:-$HOME/.config/pokemon-civ-preview/env}"
restart=1 force=0
for arg in "$@"; do
  case $arg in --no-restart) restart=0 ;; --force) force=1 ;; *) echo "unknown argument $arg" >&2; exit 2 ;; esac
done
export PATH="$(dirname "$PREVIEW_NODE"):$PATH"
www=$PREVIEW_DATA/www
exec 9>"$PREVIEW_DATA/.update.lock"
flock -n 9 || { echo "another update is running" >&2; exit 0; }
cd "$PREVIEW_WORKTREE"

branch=${PREVIEW_BRANCH:-main}
timeout 90 git fetch --quiet origin || echo "fetch failed; using the refs already here" >&2
if target=$(git rev-parse --verify -q "origin/$branch"); then
  # A local branch that already contains origin/<branch> (committed here, push pending) is newer: follow it.
  local_ref=$(git rev-parse --verify -q "refs/heads/$branch" || true)
  if [ -n "$local_ref" ] && git merge-base --is-ancestor "$target" "$local_ref"; then target=$local_ref; fi
elif target=$(git rev-parse --verify -q "refs/heads/$branch"); then
  echo "origin/$branch does not exist; following the local branch $branch" >&2
else
  echo "branch $branch not found on origin or locally; falling back to origin/main" >&2
  target=$(git rev-parse origin/main)
fi

current=$(git rev-parse HEAD)
built=$(cat "$www/current/.build-commit" 2>/dev/null || true)
if [ "$current" = "$target" ] && [ "$built" = "$target" ] && [ "$force" = 0 ]; then exit 0; fi
if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "preview worktree has local edits; not updating" >&2
  exit 1
fi
[ "$current" = "$target" ] || git checkout --quiet --detach "$target"
short=$(git rev-parse --short HEAD)

# Dependencies: only when the lockfile changed (or node_modules is missing).
lock_sha=$(sha256sum package-lock.json | awk '{print $1}')
if [ ! -d node_modules ] || [ "$(cat "$PREVIEW_DATA/.lock-sha" 2>/dev/null)" != "$lock_sha" ]; then
  echo "npm ci ($short)"
  npm ci --no-audit --no-fund --loglevel=error
  echo "$lock_sha" > "$PREVIEW_DATA/.lock-sha"
fi

out=$www/$short-$(date +%s)
echo "building $short -> $out"
if ! npx vite build --logLevel warn --outDir "$out.tmp" --emptyOutDir; then
  rm -rf "$out.tmp"
  echo "build of $short failed; still serving $(basename "$(readlink "$www/current" 2>/dev/null || echo none)")" >&2
  exit 1
fi
git rev-parse HEAD > "$out.tmp/.build-commit"
printf '{"commit":"%s","branch":"%s","subject":%s,"builtAt":"%s"}\n' "$short" "$branch" \
  "$("$PREVIEW_NODE" -e 'process.stdout.write(JSON.stringify(process.argv[1]))' "$(git log -1 --format=%s)")" \
  "$(date -Iseconds)" > "$out.tmp/.build-info.json"
mv "$out.tmp" "$out"
ln -sfn "$(basename "$out")" "$www/.current.new"
mv -T "$www/.current.new" "$www/current"   # atomic swap
# The server copy follows the worktree when it has one (older commits keep the installed copy).
[ -f tools/preview/server.ts ] && install -m 644 tools/preview/server.ts "$PREVIEW_DATA/bin/server.ts"
# Keep the three newest builds.
# (real directories only: `current` is a symlink and is never listed or removed here)
find "$www" -mindepth 1 -maxdepth 1 -type d ! -name '*.tmp' -printf '%T@ %p\n' | sort -rn | tail -n +4 | cut -d' ' -f2- | xargs -r rm -rf --
echo "preview build $short ready"
if [ "$restart" = 1 ]; then systemctl --user restart pokemon-civ-preview.service; fi
