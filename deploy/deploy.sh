#!/usr/bin/env bash
# Deploys to the YurtSpace server over SSH: builds dist/ locally, syncs it with .env, and
# (re)starts the container. The nginx site and TLS certificate are a one-time setup (README).
#   deploy/deploy.sh user@your-server -i ~/path/to/key.pem
set -euo pipefail
TARGET="$1"; shift
SSH_OPTS=(-o LogLevel=ERROR "$@")
DOMAIN="${DOMAIN:-ai.yurtspace.co}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REMOTE_DIR="yurtspace-ai-receptionist"

[ -f "$ROOT/.env" ] || { echo "Missing $ROOT/.env"; exit 1; }

echo "→ Building"
(cd "$ROOT" && pnpm -s build)

echo "→ Syncing"
ssh "${SSH_OPTS[@]}" "$TARGET" "mkdir -p $REMOTE_DIR"
rsync -az --delete -e "ssh ${SSH_OPTS[*]}" \
  --include '/dist/***' --include '/public/***' --include '/deploy/***' \
  --include '/package.json' --include '/pnpm-lock.yaml' --exclude '*' \
  "$ROOT/" "$TARGET:$REMOTE_DIR/"
sed -E "s#^PUBLIC_URL=.*#PUBLIC_URL=https://$DOMAIN#" "$ROOT/.env" | ssh "${SSH_OPTS[@]}" "$TARGET" "umask 077 && cat > $REMOTE_DIR/.env"

echo "→ Starting"
ssh "${SSH_OPTS[@]}" "$TARGET" "cd $REMOTE_DIR/deploy && docker compose up -d --build --remove-orphans && docker image prune -f >/dev/null && docker compose ps"

echo "→ Health"
for i in 1 2 3 4 5 6; do
  if ssh "${SSH_OPTS[@]}" "$TARGET" "curl -fsS http://127.0.0.1:8090/health"; then echo; exit 0; fi
  sleep 3
done
echo "Health check failed"; exit 1
