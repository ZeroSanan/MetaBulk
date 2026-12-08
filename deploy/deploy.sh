#!/usr/bin/env bash
# Deploys the latest `main` on the VPS. Run by GitHub Actions over SSH (as the forced
# command of the deploy key) or by hand:  /opt/metabulk/deploy/deploy.sh
#
# Steps: lock → fetch → backup DB → fast-forward to origin/main → rebuild + restart
# (migrations run automatically) → health check → roll code back if unhealthy.
set -euo pipefail

# Everything lives in main() so that `git merge` replacing this file mid-run is safe:
# bash has parsed the whole function before it starts executing.
main() {
  local app_dir="${APP_DIR:-/opt/metabulk}"
  local backup_dir="${BACKUP_DIR:-/root/backups}"
  cd "$app_dir"

  exec 9>/tmp/metabulk-deploy.lock
  if ! flock -n 9; then
    echo "Another deploy is already running" >&2
    exit 1
  fi

  log() { echo "==> [$(date -u +%H:%M:%S)] $*"; }

  log "Fetching origin/main"
  git fetch --quiet origin main
  local prev new
  prev="$(git rev-parse HEAD)"
  new="$(git rev-parse origin/main)"
  if [ "$prev" = "$new" ] && [ "${FORCE:-0}" != "1" ]; then
    log "Already at $(git log -1 --format='%h %s'), nothing to deploy"
    exit 0
  fi
  log "Deploying ${prev:0:7} → ${new:0:7}"
  git log --format='    %h %s' "$prev..$new" || true

  log "Backing up database"
  mkdir -p "$backup_dir"
  local dump="$backup_dir/pre-deploy-$(date +%F-%H%M%S)-${prev:0:7}.dump"
  docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -Fc "$POSTGRES_DB"' > "$dump"
  log "Backup: $dump ($(du -h "$dump" | cut -f1))"
  # keep the 10 most recent pre-deploy backups
  ls -1t "$backup_dir"/pre-deploy-*.dump 2>/dev/null | tail -n +11 | xargs -r rm -f --

  # --ff-only refuses to run if files were edited on the server or history diverged
  git merge --ff-only --quiet origin/main

  log "Building and restarting (migrations run first)"
  docker compose up -d --build --remove-orphans

  log "Waiting for health check"
  local ok=0
  for _ in $(seq 1 45); do
    if curl -fsS --max-time 3 http://127.0.0.1:3000/healthz >/dev/null 2>&1; then ok=1; break; fi
    sleep 2
  done

  if [ "$ok" != "1" ]; then
    log "Health check FAILED, rolling code back to ${prev:0:7}"
    docker compose logs --tail=60 migrate api worker || true
    git reset --hard --quiet "$prev"
    docker compose up -d --build --remove-orphans
    log "Rolled back. Database changes (if any) were NOT reverted; backup is $dump"
    exit 1
  fi

  docker image prune -f >/dev/null 2>&1 || true
  log "Deployed $(git log -1 --format='%h %s')"
  docker compose ps --format 'table {{.Service}}\t{{.Status}}'
}

main "$@"
exit
