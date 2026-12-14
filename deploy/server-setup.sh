#!/usr/bin/env bash
# Runs ON THE SERVER as root (deploy.sh calls it). Safe to re-run: each step checks before acting.
#   sudo bash /opt/tendies-alert/deploy/server-setup.sh
# The page itself is on GitHub Pages; this sets up the signup/alert service behind Aldi Stranding's
# domain at https://aldi-stranding.duckdns.org/tendies/ (no domain or certificate of its own).
set -euo pipefail

APP=/opt/tendies-alert
ETC=/etc/tendies-alert
API_URL=https://aldi-stranding.duckdns.org/tendies
SITE_URL=https://darren-lin-eng.github.io/tendies-alert/
SITE_ORIGIN=https://darren-lin-eng.github.io
say() { printf '\n== %s\n' "$*"; }

[[ -x /opt/node/bin/node ]] || { echo "/opt/node/bin/node is missing. Deploy Aldi Stranding first."; exit 1; }
[[ -f /etc/nginx/sites-available/supply-run ]] || { echo "Aldi Stranding's nginx site is missing. Deploy Aldi Stranding first."; exit 1; }

# 1. Settings (root-only). Written once as a template; you fill in the SMTP account.
install -d -m 700 "$ETC"
if [[ ! -f "$ETC/tendies-alert.env" ]]; then
  say "Writing settings template"
  umask 077
  cat > "$ETC/tendies-alert.env" <<CONF
# SMTP over implicit TLS (port 465). Fill these in, then run deploy.sh again.
SMTP_HOST=
SMTP_PORT=465
SMTP_USER=
SMTP_PASS=
# Sender shown in the inbox, e.g. Tendies Alert <you@gmail.com>
MAIL_FROM=
CONF
fi
chmod 600 "$ETC/tendies-alert.env"
# Addresses are managed here, not in the file.
sed -i '/^PUBLIC_URL=/d; /^SITE_URL=/d; /^ALLOW_ORIGIN=/d' "$ETC/tendies-alert.env"
{ echo "PUBLIC_URL=$API_URL"; echo "SITE_URL=$SITE_URL"; echo "ALLOW_ORIGIN=$SITE_ORIGIN"; } >> "$ETC/tendies-alert.env"

# Shared key Aldi Stranding uses to report sales to /api/notify. Made once, copied into its settings.
if ! grep -qE '^NOTIFY_TOKEN=.{24,}' "$ETC/tendies-alert.env"; then
  say "Generating the Aldi Stranding sale-report key"
  sed -i '/^NOTIFY_TOKEN=/d' "$ETC/tendies-alert.env"
  echo "NOTIFY_TOKEN=$(openssl rand -hex 24)" >> "$ETC/tendies-alert.env"
fi
NOTIFY_TOKEN=$(grep -E '^NOTIFY_TOKEN=' "$ETC/tendies-alert.env" | cut -d= -f2-)
if ! grep -qxF "TENDIES_TOKEN=$NOTIFY_TOKEN" /etc/supply-run/supply-run.env; then
  say "Giving Aldi Stranding the sale-report key"
  sed -i '/^TENDIES_TOKEN=/d; /^TENDIES_URL=/d' /etc/supply-run/supply-run.env
  { echo "TENDIES_URL=http://127.0.0.1:8140/api/notify"; echo "TENDIES_TOKEN=$NOTIFY_TOKEN"; } >> /etc/supply-run/supply-run.env
  systemctl try-restart supply-run.service || true
fi

# 2. Service
say "Installing the service"
install -m 644 "$APP/deploy/tendies-alert.service" /etc/systemd/system/tendies-alert.service
systemctl daemon-reload
systemctl enable tendies-alert.service

if ! grep -qE '^SMTP_HOST=.+' "$ETC/tendies-alert.env"; then
  echo
  echo "Mail isn't set up yet, so the service is not started (it refuses to take signups it can't confirm)."
  echo "Set the Gmail account:  sudo bash $APP/deploy/set-mail.sh"
  echo "(or fill in SMTP_* and MAIL_FROM in $ETC/tendies-alert.env and run deploy.sh again)"
  exit 0
fi
systemctl restart tendies-alert.service

# 3. nginx: /tendies/ on Aldi Stranding's site (its site file includes this snippet).
say "Configuring nginx"
install -m 644 "$APP/deploy/tendies-alert-limits.conf" /etc/nginx/conf.d/tendies-alert-limits.conf
install -d /etc/nginx/snippets
install -m 644 "$APP/deploy/nginx-tendies-locations.conf" /etc/nginx/snippets/tendies-alert-locations.conf
grep -q 'tendies-alert-locations' /etc/nginx/sites-available/supply-run \
  || echo "Warning: Aldi Stranding's nginx site doesn't include the snippet yet. Redeploy Aldi Stranding."
if nginx -t; then
  systemctl reload nginx
else
  echo "nginx config test failed; removing the tendies-alert snippet so other sites keep working."
  rm -f /etc/nginx/snippets/tendies-alert-locations.conf /etc/nginx/conf.d/tendies-alert-limits.conf
  exit 1
fi

# 4. Health check
say "Checking"
for i in 1 2 3 4 5; do
  curl -fsS http://127.0.0.1:8140/api/health && break
  sleep 1
done
echo
systemctl --no-pager --lines=5 status tendies-alert.service | head -12
echo
echo "Done: page at $SITE_URL, service at $API_URL/"
