#!/usr/bin/env bash
# Build and (re)start the whole stack on the server, then wait for it to be healthy.
# Run from anywhere:  bash ~/fyp/app/deploy/oracle/deploy.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
cd "$ROOT"

log()  { printf '\n==> %s\n' "$*"; }
fail() { printf '\n  x %s\n' "$*" >&2; exit 1; }

[ -f deploy/oracle/.env ]   || fail "deploy/oracle/.env is missing (copy deploy/oracle/.env.example and set DOMAIN)."
[ -f nestjs-backend/.env ]  || fail "nestjs-backend/.env is missing (copy it from your laptop)."
grep -q '^DOMAIN=..*' deploy/oracle/.env || fail "Set DOMAIN in deploy/oracle/.env"
for d in python-services/stt-tts-service/models python-services/leads-service/model \
         python-services/business-service/model python-services/llm-service/models; do
  [ -d "$d" ] || fail "Model folder $d is missing - upload the models (push-to-server.ps1 without -SkipModels)."
done

# docker group membership only applies to new logins; fall back to sudo.
DOCKER="docker"; docker info >/dev/null 2>&1 || DOCKER="sudo docker"
COMPOSE="$DOCKER compose -f deploy/oracle/docker-compose.yml --env-file deploy/oracle/.env"
DOMAIN="$(grep '^DOMAIN=' deploy/oracle/.env | cut -d= -f2- | tr -d '\r"')"

# One image at a time: building several at once on a 12 GB VM (torch installs,
# compiling llama.cpp) is what runs out of memory.
log "Building images one by one (first time: 30-60 min on an Always Free VM)"
for svc in nestjs nextjs leads-service business-service stt-tts llm-service; do
  echo "--- $svc"
  $COMPOSE build "$svc"
done

log "Starting the stack"
$COMPOSE up -d --remove-orphans

log "Waiting for health checks (models take a few minutes to load)"
deadline=$(( $(date +%s) + 900 ))
while :; do
  unhealthy="$($COMPOSE ps --format '{{.Service}} {{.Health}}' | awk '$2!="" && $2!="healthy"{print $1"("$2")"}' | xargs)"
  [ -z "$unhealthy" ] && break
  [ "$(date +%s)" -gt "$deadline" ] && { echo "Still not healthy: $unhealthy"; $COMPOSE ps; fail "See logs: $COMPOSE logs --tail 100 <service>"; }
  echo "  waiting: $unhealthy"
  sleep 15
done
$COMPOSE ps

log "Checking the public link (certificate issue can take a minute)"
for i in $(seq 1 20); do
  if curl -fsS "https://$DOMAIN/api/health" >/dev/null 2>&1; then
    printf '\n  Live at: https://%s\n\n' "$DOMAIN"
    exit 0
  fi
  sleep 6
done
echo "  The stack is healthy but https://$DOMAIN is not answering yet."
echo "  Check: ports 80/443 open in the Oracle security list, DNS of $DOMAIN -> this VM's IP,"
echo "  and: $COMPOSE logs caddy --tail 50"
