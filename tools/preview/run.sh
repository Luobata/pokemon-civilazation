#!/usr/bin/env bash
# systemd ExecStart for pokemon-civ-preview.service (docs/tech/android-client.md). Installed as a copy under
# ~/.local/share/pokemon-civ-preview/bin so it never changes under a checkout.
set -euo pipefail
. "${POKEMON_CIV_PREVIEW_ENV:-$HOME/.config/pokemon-civ-preview/env}"
www=$PREVIEW_DATA/www/current
[ -e "$www/index.html" ] || { echo "no build at $www yet: run $PREVIEW_DATA/bin/update.sh" >&2; exit 1; }
args=("$PREVIEW_DATA/bin/server.ts" --root "$www" --api-root "$PREVIEW_WORKTREE"
      --host "$PREVIEW_HOST" --port "$PREVIEW_PORT" --save-dir "$PREVIEW_SAVE_DIR" --app-dir "$PREVIEW_APP_DIR")
if [ -n "${PREVIEW_TLS_PORT:-}" ] && [ -s "$PREVIEW_CERT_DIR/server-chain.crt" ]; then
  args+=(--tls-port "$PREVIEW_TLS_PORT" --tls-cert "$PREVIEW_CERT_DIR/server-chain.crt"
         --tls-key "$PREVIEW_CERT_DIR/server.key" --ca-cert "$PREVIEW_CERT_DIR/ca.crt")
fi
echo "preview: $(git -C "$PREVIEW_WORKTREE" rev-parse --short HEAD) $(git -C "$PREVIEW_WORKTREE" log -1 --format=%s | cut -c1-80)"
exec "$PREVIEW_NODE" --disable-warning=ExperimentalWarning "${args[@]}"
