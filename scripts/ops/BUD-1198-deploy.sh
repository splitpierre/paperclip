#!/usr/bin/env bash
# BUD-1198 / BUD-1201: deploy the workspace validation fix and the wake
# circuit-breaker onto the running 2026.1117.0 install, as an overlay.
#
# What it changes (server only, no DB migration):
#   - persisted-workspace-source: repository URLs compare without a trailing .git or /
#   - fresh-workspace-seed: fetches the exact base commit when a seed clone lacks it
#   - blocker-stall-wakeups: a stall run that failed workspace validation is not re-sent every 10 min
#   - heartbeat/queue + workspace-failure-breaker: after 3 runs in a row fail before the agent
#     starts, automatic wakes on that task stop and the task gets one notice
#
# Run from a checkout of splitpierre/paperclip bu/main-1117 that contains the
# BUD-1201 PR, with dependencies installed (pnpm install --frozen-lockfile):
#   bash scripts/ops/BUD-1198-deploy.sh --dry-run     # preflight + list the files that would change
#   bash scripts/ops/BUD-1198-deploy.sh --apply       # preflight, overlay deploy, restart, check
#   bash scripts/ops/BUD-1198-deploy.sh --check       # verify the live install has the fix
#   bash scripts/ops/BUD-1198-deploy.sh --rollback    # restore the files this deploy replaced
#
# Safe to re-run: --apply with nothing to change exits after "Nothing to do.".
# It never touches workspaces, worktrees, branches or the database.
set -euo pipefail
umask 077

BASE_VERSION="2026.1117.0"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
INSTALL="$HOME/.paperclip/cli/installs/npm/$BASE_VERSION/node_modules/@paperclipai/server/dist"
BACKUPS="$HOME/.paperclip/cli/overlay-backups"
STATE="$BACKUPS/BUD-1198-backup.txt"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3100/api/health}"
SERVICE_NAME="${PAPERCLIP_SYSTEMD_SERVICE:-paperclipai.service}"
# Deployed overlays that are not in a mainline branch before BUD-1201 (BUD-1200 §0).
# Deploying from a checkout without them would silently revert them.
REQUIRED_COMMITS=(37eca778d3 a7fab73ff3)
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
      echo "       Use a checkout of bu/main-1117 after the BUD-1190 and BUD-1201 PRs are merged." >&2
      exit 1
    fi
  done
  if [ ! -f "$REPO/server/src/services/heartbeat/workspace-failure-breaker.ts" ] \
    || ! grep -q "sameRepositoryIdentity" "$REPO/server/src/services/persisted-workspace-source.ts"; then
    echo "ERROR: this checkout does not contain the BUD-1201 fix." >&2
    exit 1
  fi
  if [ -n "$(git -C "$REPO" status --porcelain --untracked-files=no)" ]; then
    echo "ERROR: tracked files are modified in $REPO; deploy from a clean checkout." >&2
    exit 1
  fi
  [ -d "$REPO/node_modules" ] || { echo "ERROR: run 'pnpm install --frozen-lockfile' in $REPO first." >&2; exit 1; }
  [ -d "$INSTALL" ] || { echo "ERROR: $INSTALL not found (installed version changed?)" >&2; exit 1; }
  echo "Preflight OK"
}

check() {
  step "Check: health and fix markers in the live install"
  local failed=0 code
  code="$(curl -s -o /dev/null -w '%{http_code}' "$HEALTH_URL" || true)"
  if [ "$code" = 200 ]; then echo "OK   health $HEALTH_URL -> HTTP 200"; else echo "FAIL health $HEALTH_URL -> HTTP $code"; failed=1; fi
  marker() {
    if [ -f "$INSTALL/$1" ] && grep -q -- "$2" "$INSTALL/$1"; then echo "OK   $1 contains '$2'"
    else echo "FAIL $1 does not contain '$2'"; failed=1; fi
  }
  marker services/persisted-workspace-source.js "sameRepositoryIdentity"
  marker services/fresh-workspace-seed.js "no-write-fetch-head"
  marker services/recovery/blocker-stall-wakeups.js "DETERMINISTIC_SETUP_FAILURE_CODES"
  marker services/heartbeat/workspace-failure-breaker.js "issue.workspace_failure_breaker_open"
  marker services/heartbeat/queue.js "readWorkspaceFailureStreak"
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
    echo "Expected: server/dist files under services/ (persisted-workspace-source, fresh-workspace-seed,"
    echo "recovery/blocker-stall-wakeups, heartbeat/queue, heartbeat/workspace-failure-breaker) and nothing"
    echo "from the claude-local adapter or plugin-ui-static (those are already deployed)."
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
    echo "Rollback, if needed: bash $REPO/scripts/ops/BUD-1198-deploy.sh --rollback"
    ;;
  --check)
    check
    ;;
  --rollback)
    [ -f "$STATE" ] || { echo "ERROR: no BUD-1198 deploy recorded in $STATE; nothing to roll back." >&2; exit 1; }
    backup="$(cat "$STATE")"
    [ -f "$backup/plan.tsv" ] || { echo "ERROR: backup $backup is missing its plan.tsv." >&2; exit 1; }
    step "Rollback: restoring the files replaced by $backup and restarting $SERVICE_NAME"
    bash "$REPO/scripts/bu/overlay-rollback.sh" "$backup"
    rm -f "$STATE"
    step "After rollback"
    code="$(curl -s -o /dev/null -w '%{http_code}' "$HEALTH_URL" || true)"
    echo "Health: HTTP $code (expected 200). The previous overlays (37eca778d3, a7fab73ff3) stay in place."
    ;;
  *)
    usage
    ;;
esac
