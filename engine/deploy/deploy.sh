#!/usr/bin/env bash
# Run ON the Hetzner server, from a checkout of this repo:  bash engine/deploy/deploy.sh
# First time: copy engine/deploy/.env.example to engine/deploy/.env and fill it in.
set -euo pipefail
cd "$(dirname "$0")"
[ -f .env ] || { echo "Missing engine/deploy/.env (copy .env.example first)"; exit 1; }
git -C ../.. pull --ff-only
# The commit this engine runs (HQ's "Deploy needed" compares it with GitHub main; /health shows it short).
ENGINE_COMMIT="$(git -C ../.. rev-parse HEAD)"
export ENGINE_COMMIT
echo "Deploying commit ${ENGINE_COMMIT:0:7}"
# Key files go in a private folder only the engine (container user 1000) can read.
mkdir -p secrets
if [ -f google-sa.json ]; then mv google-sa.json secrets/google-sa.json; fi
chown -R 1000:1000 secrets && chmod 700 secrets && find secrets -type f -exec chmod 600 {} +
# The image build also builds Dulcy HQ's web app (hq/web) inside Docker; no Node needed on the server.
# Build first, while the old engine keeps working; then swap. The old engine takes no new job and finishes the one it
# is running (at most 2.5 min, then it stops anyway; docker-compose.yml stop_grace_period 3m is the backstop).
docker compose build
echo "Restarting the engine: a running job may finish first (at most 2.5 minutes)."
docker compose up -d
# Up when /health answers (it migrates first): look every 2 s, for at most 60 s.
for _ in $(seq 1 30); do curl -fsS -o /dev/null http://127.0.0.1:8090/health 2>/dev/null && break; sleep 2; done
curl -fsS http://127.0.0.1:8090/health && echo && echo "Engine is up."
HQ_HOST="$(grep -E '^HQ_HOST=' .env | tail -1 | cut -d= -f2- || true)"
# HQ answers on its host name too (the app page; the API needs a login).
curl -fsS -o /dev/null -H "Host: ${HQ_HOST:-hq.dulcy.io}" http://127.0.0.1:8090/ && echo "HQ is up." || echo "HQ page not served yet (check HQ_HOST and the build)."
PORTAL_HOST="$(grep -E '^PORTAL_HOST=' .env | tail -1 | cut -d= -f2- || true)"
# The client portal answers on its host name (the portal page only; HQ's app is never served there).
curl -fsS -H "Host: ${PORTAL_HOST:-portal.dulcy.io}" http://127.0.0.1:8090/ | grep -q "client portal" && echo "Portal is up." || echo "Portal page not served yet (check PORTAL_HOST and the build)."
# Keep the disk from filling (live 2026-12-09: 100% full stopped the database). Removes only old engine images and
# build leftovers, and caps the system log; never volumes, so the database and n8n data are untouched.
docker image prune -f >/dev/null 2>&1 || true
# All build cache, not just 48 h old: several deploys in one day left 1.7 GB (live 2026-12-10, disk 92%).
docker builder prune -af >/dev/null 2>&1 || true
journalctl --vacuum-size=500M >/dev/null 2>&1 || true
df -h / | awk 'NR==2 { print "Disk: " $5 " used, " $4 " free." }'
