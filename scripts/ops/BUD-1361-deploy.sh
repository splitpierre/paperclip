#!/usr/bin/env bash
# BUD-1361: deploy the claude_local auth-misclassification fix onto the running
# 2026.1117.0 install, as an overlay.
#
# What it changes (claude-local adapter only, no server code, no DB migration):
#   - parse.ts: the login-prompt markers ("unauthorized", "login required", ...)
#     no longer match tool output, skill text or model output in the stdout
#     stream. A successful terminal result never reports "login required".
#   - execute.ts: a run whose CLI already emitted a successful result and was
#     then stopped only to reap a leftover background task (SIGTERM, exit 143)
#     is reported with exit 0, so it finishes as succeeded instead of failed /
#     claude_auth_required, and never requests provider auth repair.
#
# Run from a checkout of splitpierre/paperclip bu/main-1117 that contains the
# BUD-1361 PR, with dependencies installed (pnpm install --frozen-lockfile):
#   bash scripts/ops/BUD-1361-deploy.sh --dry-run     # preflight + list the files that would change
#   bash scripts/ops/BUD-1361-deploy.sh --apply       # preflight, overlay deploy, restart, check
#   bash scripts/ops/BUD-1361-deploy.sh --check       # verify the live install has the fix
#   bash scripts/ops/BUD-1361-deploy.sh --rollback    # restore the files this deploy replaced
#
# Safe to re-run: --apply with nothing to change exits after "Nothing to do.".
# It never touches workspaces, worktrees, branches or the database.
set -euo pipefail
umask 077

BASE_VERSION="2026.1117.0"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
INSTALL="$HOME/.paperclip/cli/installs/npm/$BASE_VERSION/node_modules/@paperclipai"
ADAPTER_DIST="$INSTALL/adapter-claude-local/dist/server"
BACKUPS="$HOME/.paperclip/cli/overlay-backups"
STATE="$BACKUPS/BUD-1361-backup.txt"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3100/api/health}"
SERVICE_NAME="${PAPERCLIP_SYSTEMD_SERVICE:-paperclipai.service}"
# Overlays already deployed from bu/main-1117. Deploying from a checkout without
# them would silently revert them.
REQUIRED_COMMITS=(37eca778d3 a7fab73ff3 9c1b5accf2 514ea80f02)
export PATH="$HOME/.local/bin:/home/linuxbrew/.linuxbrew/bin:$PATH"

usage() {
  echo "Usage: $0 --dry-run | --apply | --check | --rollback" >&2
  exit 2
}

step() {
  echo ""
  echo "==> $1"
}

preflight() {
  step "Preflight: tools, checkout and fix present"
  for cmd in git node npx pnpm curl systemctl; do
    command -v "$cmd" > /dev/null || { echo "ERROR: $cmd not found on PATH" >&2; exit 1; }
  done
  echo "Repository : $REPO"
  echo "Git HEAD   : $(git -C "$REPO" rev-parse --short HEAD) ($(git -C "$REPO" branch --show-current || true))"
  for commit in "${REQUIRED_COMMITS[@]}"; do
    if ! git -C "$REPO" merge-base --is-ancestor "$commit" HEAD 2> /dev/null; then
      echo "ERROR: HEAD does not contain deployed overlay commit $commit; deploying would revert it." >&2
      echo "       Use a checkout of bu/main-1117 after the BUD-1361 PR is merged." >&2
      exit 1
    fi
  done
  if ! grep -q "nonJsonStdoutLines" "$REPO/packages/adapters/claude-local/src/server/parse.ts" \
    || ! grep -q "stoppedAfterSuccessfulResult" "$REPO/packages/adapters/claude-local/src/server/execute.ts"; then
    echo "ERROR: this checkout does not contain the BUD-1361 fix." >&2
    exit 1
  fi
  if [ -n "$(git -C "$REPO" status --porcelain --untracked-files=no)" ]; then
    echo "ERROR: tracked files are modified in $REPO; deploy from a clean checkout." >&2
    exit 1
  fi
  [ -d "$REPO/node_modules" ] || { echo "ERROR: run 'pnpm install --frozen-lockfile' in $REPO first." >&2; exit 1; }
  [ -d "$ADAPTER_DIST" ] || { echo "ERROR: $ADAPTER_DIST not found (installed version changed?)" >&2; exit 1; }
  # The overlay ships every compiled difference from the release. If the BUD-1198
  # overlay is not live yet, this deploy would ship it too; stop instead.
  if ! bash "$REPO/scripts/ops/BUD-1198-deploy.sh" --check > /dev/null 2>&1; then
    echo "ERROR: the BUD-1198 overlay is not live (scripts/ops/BUD-1198-deploy.sh --check fails)." >&2
    echo "       This deploy would also ship it. Deploy BUD-1198 first, then re-run." >&2
    exit 1
  fi
  echo "Preflight OK"
}

check() {
  step "Check: health and fix markers in the live install"
  local failed=0 code
  code="$(curl -s -o /dev/null -w '%{http_code}' "$HEALTH_URL" || true)"
  if [ "$code" = 200 ]; then echo "OK   health $HEALTH_URL -> HTTP 200"; else echo "FAIL health $HEALTH_URL -> HTTP $code"; failed=1; fi
  marker() {
    if [ -f "$ADAPTER_DIST/$1" ] && grep -q -- "$2" "$ADAPTER_DIST/$1"; then echo "OK   adapter-claude-local/dist/server/$1 contains '$2'"
    else echo "FAIL adapter-claude-local/dist/server/$1 does not contain '$2'"; failed=1; fi
  }
  marker parse.js "nonJsonStdoutLines"
  marker execute.js "stoppedAfterSuccessfulResult"
  if systemctl --user is-active --quiet "$SERVICE_NAME"; then echo "OK   $SERVICE_NAME is active"
  else echo "FAIL $SERVICE_NAME is not active"; failed=1; fi
  if [ "$failed" = 0 ]; then echo "CHECK PASSED"; else echo "CHECK FAILED"; return 1; fi
}

case "${1:-}" in
  --dry-run)
    preflight
    step "Dry run: build and list the files the overlay would replace"
    bash "$REPO/scripts/bu/overlay-deploy.sh" --dry-run
    echo ""
    echo "Expected: adapter-claude-local/dist/server/parse.js and execute.js (in the install and in"
    echo "/data/projects/paperclip-adapters if present), and no server/dist files."
    ;;
  --apply)
    preflight
    before="$(readlink -f "$BACKUPS/current" 2> /dev/null || true)"
    step "Apply: overlay deploy (builds, backs up replaced files, restarts $SERVICE_NAME, health-checks)"
    echo "If the server does not become healthy, overlay-deploy.sh rolls itself back."
    bash "$REPO/scripts/bu/overlay-deploy.sh"
    after="$(readlink -f "$BACKUPS/current" 2> /dev/null || true)"
    if [ -n "$after" ] && [ "$after" != "$before" ]; then
      echo "$after" > "$STATE"
      echo "Backup of the replaced files: $after (recorded in $STATE)"
    fi
    check
    echo ""
    echo "Rollback, if needed: bash $REPO/scripts/ops/BUD-1361-deploy.sh --rollback"
    ;;
  --check)
    check
    ;;
  --rollback)
    [ -f "$STATE" ] || { echo "ERROR: no BUD-1361 deploy recorded in $STATE; nothing to roll back." >&2; exit 1; }
    backup="$(cat "$STATE")"
    [ -f "$backup/plan.tsv" ] || { echo "ERROR: backup $backup is missing its plan.tsv." >&2; exit 1; }
    step "Rollback: restoring the files replaced by $backup and restarting $SERVICE_NAME"
    bash "$REPO/scripts/bu/overlay-rollback.sh" "$backup"
    rm -f "$STATE"
    step "After rollback"
    code="$(curl -s -o /dev/null -w '%{http_code}' "$HEALTH_URL" || true)"
    echo "Health: HTTP $code (expected 200). The earlier overlays (BUD-1190, BUD-1198) stay in place."
    ;;
  *)
    usage
    ;;
esac
