#!/usr/bin/env bash
# Release the current RenderHaus commit. Runtime data remains in /var/lib/h3-studio.
# Health identity stays h3-studio for compatibility with existing releases.
set -euo pipefail
HOST="${RENDERHAUS_DEPLOY_HOST:-${H3_DEPLOY_HOST:-renderhaus-host}}"
cd "$(dirname "$0")/.."

if [ -n "$(git status --porcelain)" ]; then
  echo "Working tree is dirty — commit first (each deploy is pinned to a commit)." >&2
  exit 1
fi
# Production runs only what is on prod and on GitHub, under a version nobody shipped before.
BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [ "$BRANCH" != prod ]; then
  echo "Deploy from the prod branch (current: $BRANCH). Merge into prod first; see docs/RELEASING.md." >&2
  exit 1
fi
git fetch -q --tags origin prod
if [ "$(git rev-parse HEAD)" != "$(git rev-parse origin/prod)" ]; then
  echo "Local prod differs from origin/prod. Push or pull first so GitHub has exactly what ships." >&2
  exit 1
fi
npm run -s release-version
VERSION="$(node -p "require('./package.json').version")"
TAG="v$VERSION"
if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null && [ "$(git rev-list -n 1 "$TAG")" != "$(git rev-parse HEAD)" ]; then
  echo "$TAG already marks another commit. Bump the version first (npm run bump -- <kind>)." >&2
  exit 1
fi
RELEASE_CHECK_SUMMARY="$(node scripts/release-record.mjs)" || exit 1
REV="$(git rev-parse --short=12 HEAD)"
echo "Building RenderHaus $VERSION ($REV)…"
npm run build

# Resolve and verify the generated local cleanup target before the EXIT trap can remove it.
TMP_PARENT_LOCAL="$(cd "${TMPDIR:-/tmp}" && pwd -P)"
TMPDIR_LOCAL="$(mktemp -d "$TMP_PARENT_LOCAL/renderhaus-deploy.XXXXXXXX")"
TMPDIR_LOCAL="$(cd "$TMPDIR_LOCAL" && pwd -P)"
case "$TMPDIR_LOCAL" in
  "$TMP_PARENT_LOCAL"/renderhaus-deploy.*) ;;
  *) echo "Unexpected local staging directory: $TMPDIR_LOCAL" >&2; exit 1 ;;
esac
trap 'rm -rf "$TMPDIR_LOCAL"' EXIT
TAR="h3-studio-$REV-$(basename "$TMPDIR_LOCAL").tar.gz"
tar -czf "$TMPDIR_LOCAL/$TAR" dist package.json package-lock.json scripts/ops-check.mjs scripts/alert-notify.mjs scripts/backup-common.mjs scripts/backup.mjs scripts/restore-drill.mjs scripts/drill-network-block.mjs
scp -q "$TMPDIR_LOCAL/$TAR" "$HOST:/tmp/$TAR"

ssh "$HOST" "bash -s -- $REV $TAR" <<'REMOTE'
set -euo pipefail
REV="$1"
TAR="$2"
LIVE=/opt/h3-studio
RELEASES=/opt/h3-studio-releases
STAGE=""
NEW_RELEASE=""
PREVIOUS=""
PREVIOUS_REV=""
STOPPED=0
COMMITTED=0

health() {
  local expected="$1" body
  for _ in $(seq 1 40); do
    if systemctl is-active --quiet h3-studio &&
      body="$(sudo curl --connect-timeout 2 --max-time 3 -fsS http://127.0.0.1:4310/api/health 2>/dev/null)" &&
      printf '%s' "$body" | node -e 'let s=""; process.stdin.on("data", x => s += x); process.stdin.on("end", () => { try { const h = JSON.parse(s); if (h.ok !== true || h.name !== "h3-studio" || h.revision !== process.argv[1]) process.exitCode = 1; } catch { process.exitCode = 1; } });' "$expected"; then
      echo "Healthy: $body"
      return 0
    fi
    sleep 0.5
  done
  return 1
}

switch_to() {
  # The link and destination are on /opt; rename replaces an existing symlink atomically.
  local target="$1" link="$NEW_RELEASE/.switch-link"
  sudo rm -f "$link"
  sudo ln -s "$target" "$link"
  sudo mv -Tf "$link" "$LIVE"
}

cleanup() {
  local status=$?
  trap - EXIT
  if [ "$STOPPED" = 1 ] && [ "$COMMITTED" = 0 ]; then
    echo "Deployment failed; restoring previous code $PREVIOUS_REV." >&2
    if ! sudo systemctl stop h3-studio; then
      echo "Could not stop service for rollback; manual recovery required." >&2
    else
      # The legacy directory may still be in place if its move failed.
      if [ -d "$PREVIOUS" ] && { [ -L "$LIVE" ] || [ ! -e "$LIVE" ]; }; then
        if ! switch_to "$PREVIOUS"; then
          echo "Rollback pointer failed; service left stopped; recover $PREVIOUS manually." >&2
          status=1
          [ -z "$STAGE" ] || rm -rf "$STAGE"
          rm -f "/tmp/$TAR"
          exit "$status"
        fi
      fi
      if [ ! -f "$LIVE/REVISION" ] || [ "$(cat "$LIVE/REVISION")" != "$PREVIOUS_REV" ]; then
        echo "Previous release is unavailable; service left stopped; recover $PREVIOUS manually." >&2
      elif sudo systemctl start h3-studio && health "$PREVIOUS_REV"; then
        echo "Previous release restored and healthy." >&2
      else
        echo "Rollback health check failed; inspect journalctl -u h3-studio -n 100." >&2
      fi
    fi
    status=1
  fi
  [ -z "$STAGE" ] || rm -rf "$STAGE"
  rm -f "/tmp/$TAR"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

# Serialize the whole transition, including rollback. A second deploy must not
# change the pointer while the first is verifying or recovering.
exec 9>/tmp/h3-studio-deploy.lock
flock -n 9 || { echo "Another deployment is running." >&2; exit 1; }

# Preserve the existing installation and require an identifiable rollback target.
[ -d "$LIVE" ] && [ -f "$LIVE/REVISION" ] || { echo "Existing release or REVISION missing; manual setup required." >&2; exit 1; }
PREVIOUS_REV="$(cat "$LIVE/REVISION")"
[ -n "$PREVIOUS_REV" ] || { echo "Existing REVISION is empty." >&2; exit 1; }
if [ "$(systemctl show h3-studio -p TimeoutStopUSec --value)" != "infinity" ]; then
  echo "Install and reload the service unit with TimeoutStopSec=infinity before deploying." >&2
  exit 1
fi
if [ "$(systemctl show h3-studio -p KillMode --value)" != "mixed" ]; then
  echo "Install and reload the service unit with KillMode=mixed before deploying." >&2
  exit 1
fi
STAGE="$(mktemp -d /tmp/h3-studio-stage.XXXXXX)"
tar -xzf "/tmp/$TAR" -C "$STAGE"
(cd "$STAGE" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error)
echo "$REV" > "$STAGE/REVISION"
sudo mkdir -p "$RELEASES"
NEW_RELEASE="$(sudo mktemp -d "$RELEASES/release-$REV.XXXXXX")"
sudo cp -a "$STAGE/." "$NEW_RELEASE/"
sudo chown -R root:root "$NEW_RELEASE"
sudo chmod -R go-w,a+rX "$NEW_RELEASE"

if [ -L "$LIVE" ]; then
  PREVIOUS="$(readlink -f "$LIVE")"
else
  # A legacy directory cannot be replaced by a symlink in one rename. Stop first,
  # then retain it intact as the rollback release during this one-time migration.
  PREVIOUS="$(sudo mktemp -d "$RELEASES/legacy.XXXXXX")"
  sudo rmdir "$PREVIOUS"
fi
STOPPED=1
sudo systemctl stop h3-studio
if [ ! -L "$LIVE" ]; then
  sudo mv -T "$LIVE" "$PREVIOUS"
fi
switch_to "$NEW_RELEASE"
sudo systemctl start h3-studio
if ! health "$REV"; then
  echo "New release failed health verification." >&2
  exit 1
fi
COMMITTED=1
echo "Deployed $REV; previous release retained at $PREVIOUS."
REMOTE

# Mark what shipped. A failed tag push does not undo a healthy deploy.
if ! git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
  git tag -a "$TAG" -m "RenderHaus $VERSION" -m "$RELEASE_CHECK_SUMMARY"
fi
git push -q origin "refs/tags/$TAG" || echo "Deployed $VERSION, but pushing tag $TAG failed; run: git push origin $TAG" >&2
echo "Released RenderHaus $VERSION ($REV)."
