#!/usr/bin/env bash
# Install / refresh the always-on 宝可梦文明 phone preview as systemd --user units (docs/tech/android-client.md).
#
#   tools/preview/install.sh                                   # http :8860, https :8861, follows main
#   PREVIEW_BRANCH=feat/x tools/preview/install.sh             # follow another branch
#   PREVIEW_PORT=8870 PREVIEW_TLS_PORT=8871 tools/preview/install.sh
#
# Creates (idempotently):
#   <repo>/../pokemon-civilazation-preview   detached worktree that follows origin/$PREVIEW_BRANCH
#   ~/.local/share/pokemon-civ-preview/      www/ (builds, `current` symlink), saves/, certs/, app/ (APK), bin/
#   ~/.config/pokemon-civ-preview/env        settings read by run.sh / update.sh
#   ~/.config/systemd/user/pokemon-civ-preview{,-update}.{service,timer}
# Needs `loginctl enable-linger $USER` once so the units start at boot without a login.
# Separate from the PokeTactics preview (8820/8821/8830/8831): own ports, CA, data and units.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(git -C "$here" rev-parse --path-format=absolute --git-common-dir | sed 's#/\.git$##')
data=${PREVIEW_DATA:-$HOME/.local/share/pokemon-civ-preview}
[ -f "$data/current/release.json" ] && [ -s "$data/inbox/approval.json" ] || {
  echo "prepare the baseline and approval first (docs/tech/preview-gate.md)" >&2
  exit 1
}
conf_dir=$HOME/.config/pokemon-civ-preview
env_file=$conf_dir/env
units=$HOME/.config/systemd/user
unit=pokemon-civ-preview

# Explicit environment wins over the saved file.
saved_branch=${PREVIEW_BRANCH:-} saved_port=${PREVIEW_PORT:-} saved_tls=${PREVIEW_TLS_PORT-unset}
if [ -f "$env_file" ]; then . "$env_file"; fi
[ -n "$saved_branch" ] && PREVIEW_BRANCH=$saved_branch
[ -n "$saved_port" ] && PREVIEW_PORT=$saved_port
[ "$saved_tls" != unset ] && PREVIEW_TLS_PORT=$saved_tls
PREVIEW_PORT=${PREVIEW_PORT:-8860}
PREVIEW_TLS_PORT=${PREVIEW_TLS_PORT-8861}
PREVIEW_HOST=${PREVIEW_HOST:-0.0.0.0}
PREVIEW_BRANCH=${PREVIEW_BRANCH:-main}
PREVIEW_WORKTREE=${PREVIEW_WORKTREE:-$(dirname "$repo")/pokemon-civilazation-preview}
PREVIEW_DATA=$data
PREVIEW_SAVE_DIR=${PREVIEW_SAVE_DIR:-$data/saves}
PREVIEW_CERT_DIR=${PREVIEW_CERT_DIR:-$data/certs}
PREVIEW_APP_DIR=${PREVIEW_APP_DIR:-$data/app}
PREVIEW_NODE=${PREVIEW_NODE:-$(command -v node)}
[ -x "$PREVIEW_NODE" ] || { echo "node not found (set PREVIEW_NODE)" >&2; exit 1; }
"$PREVIEW_NODE" -e 'process.exit(+process.versions.node.split(".")[0] >= 22 ? 0 : 1)' \
  || { echo "Node 22+ required ($PREVIEW_NODE)" >&2; exit 1; }

port_owner() { ss -Hltnp "sport = :$1" 2>/dev/null | head -1; }
running=$(systemctl --user is-active "$unit.service" 2>/dev/null || true)
for port in "$PREVIEW_PORT" ${PREVIEW_TLS_PORT:+"$PREVIEW_TLS_PORT"}; do
  owner=$(port_owner "$port")
  if [ -n "$owner" ] && [ "$running" != active ]; then
    echo "port $port is already in use: $owner" >&2
    exit 1
  fi
done

mkdir -p "$data/bin" "$data/inbox" "$PREVIEW_SAVE_DIR" "$PREVIEW_APP_DIR" "$conf_dir" "$units"
if [ ! -e "$PREVIEW_WORKTREE/.git" ]; then
  git -C "$repo" fetch --quiet origin || true
  start=origin/$PREVIEW_BRANCH
  git -C "$repo" rev-parse --verify -q "$start" >/dev/null || start=origin/main
  git -C "$repo" worktree add --detach "$PREVIEW_WORKTREE" "$start"
fi

if [ -n "$PREVIEW_TLS_PORT" ]; then
  # Certificate names: every IPv4 of this machine (LAN + VPN), plus localhost.
  names=${PREVIEW_TLS_NAMES:-"$(hostname -I | tr ' ' '\n' | grep -E '^[0-9]+(\.[0-9]+){3}$' | tr '\n' ' ')localhost 127.0.0.1"}
  # shellcheck disable=SC2086
  "$here/make_cert.sh" "$PREVIEW_CERT_DIR" $names
fi

# Runner scripts and the server live outside the worktree so a checkout never changes them mid-run;
# run.sh resolves one immutable release for both the API and web root.
install -m 755 "$here/run.sh" "$here/update.sh" "$here/make_cert.sh" "$data/bin/"
install -m 644 "$here/release.mjs" "$data/bin/release.mjs"
printf '{"type":"module","private":true}\n' > "$data/bin/package.json"
cat > "$env_file" <<EOF
# 宝可梦文明 phone preview (docs/tech/android-client.md); read by run.sh and update.sh. Re-run install.sh after edits.
PREVIEW_PORT=$PREVIEW_PORT
PREVIEW_TLS_PORT=$PREVIEW_TLS_PORT
PREVIEW_HOST=$PREVIEW_HOST
PREVIEW_BRANCH=$PREVIEW_BRANCH
PREVIEW_WORKTREE=$PREVIEW_WORKTREE
PREVIEW_DATA=$PREVIEW_DATA
PREVIEW_SAVE_DIR=$PREVIEW_SAVE_DIR
PREVIEW_CERT_DIR=$PREVIEW_CERT_DIR
PREVIEW_APP_DIR=$PREVIEW_APP_DIR
PREVIEW_NODE=$PREVIEW_NODE
EOF

cat > "$units/$unit.service" <<EOF
[Unit]
Description=宝可梦文明 phone preview (follows $PREVIEW_BRANCH): http :$PREVIEW_PORT${PREVIEW_TLS_PORT:+ / https :$PREVIEW_TLS_PORT}
After=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart=$data/bin/run.sh
Restart=always
RestartSec=3
TimeoutStopSec=10

[Install]
WantedBy=default.target
EOF
cat > "$units/$unit-update.service" <<EOF
[Unit]
Description=Check approved bundle for $PREVIEW_BRANCH for the 宝可梦文明 preview and restart it

[Service]
Type=oneshot
ExecStart=$data/bin/update.sh
TimeoutStartSec=15min
Nice=10
EOF
cat > "$units/$unit-update.timer" <<EOF
[Unit]
Description=Check for new $PREVIEW_BRANCH commits for the 宝可梦文明 preview every 2 minutes

[Timer]
OnBootSec=1min
OnUnitActiveSec=2min
RandomizedDelaySec=15s

[Install]
WantedBy=timers.target
EOF

systemctl --user daemon-reload
# Requires a verified baseline and approved inbox. See docs/tech/preview-gate.md.
"$data/bin/update.sh" --no-restart
systemctl --user enable "$unit.service" "$unit-update.timer" >/dev/null
systemctl --user restart "$unit.service"
systemctl --user start "$unit-update.timer"
loginctl show-user "$USER" -p Linger 2>/dev/null | grep -q yes \
  || echo "note: run 'loginctl enable-linger $USER' so the preview starts at boot" >&2
for _ in $(seq 1 40); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PREVIEW_PORT/healthz" && break
  sleep 0.5
done
ip=$(hostname -I | awk '{print $1}')
echo "preview http://$ip:$PREVIEW_PORT/  (worktree $PREVIEW_WORKTREE @ $(git -C "$PREVIEW_WORKTREE" rev-parse --short HEAD))"
[ -n "$PREVIEW_TLS_PORT" ] && echo "https   https://$ip:$PREVIEW_TLS_PORT/  (CA: http://$ip:$PREVIEW_PORT/ca.crt)"
echo "app     http://$ip:$PREVIEW_PORT/app  (Android shell APK from tools/android/build.sh)"
