#!/usr/bin/env bash
# Runs on your PC (Git Bash). Tests, uploads the app and runs server-setup.sh on the Oracle server.
#   bash deploy/deploy.sh <subdomain>.duckdns.org
# Env overrides: SSH_HOST (default ubuntu@10.66.66.1, over WireGuard), SSH_KEY (default ~/.ssh/oracle.key)
set -euo pipefail

DOMAIN="${1:?usage: deploy.sh <subdomain>.duckdns.org}"
SSH_HOST="${SSH_HOST:-ubuntu@10.66.66.1}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/oracle.key}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SSH=(ssh -i "$SSH_KEY" -o BatchMode=yes "$SSH_HOST")

echo "== Testing"
(cd "$ROOT" && npm test --silent)

echo "== Packaging"
PKG="$(mktemp -d)/tendies-alert.tgz"
tar -czf "$PKG" -C "$ROOT" package.json src public deploy

echo "== Uploading to $SSH_HOST"
scp -i "$SSH_KEY" -o BatchMode=yes "$PKG" "$SSH_HOST:/tmp/tendies-alert.tgz"

echo "== Installing"
"${SSH[@]}" "set -e
  sudo mkdir -p /opt/tendies-alert
  sudo rm -rf /opt/tendies-alert/src /opt/tendies-alert/public /opt/tendies-alert/deploy
  sudo tar -xzf /tmp/tendies-alert.tgz -C /opt/tendies-alert --no-same-owner
  sudo chown -R root:root /opt/tendies-alert && sudo chmod -R go-w,a+rX /opt/tendies-alert
  rm -f /tmp/tendies-alert.tgz
  sudo bash /opt/tendies-alert/deploy/server-setup.sh '$DOMAIN'"
rm -f "$PKG"
