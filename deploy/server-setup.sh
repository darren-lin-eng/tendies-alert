#!/usr/bin/env bash
# Runs ON THE SERVER as root (deploy.sh calls it). Safe to re-run: each step checks before acting.
#   sudo bash /opt/tendies-alert/deploy/server-setup.sh <subdomain>.duckdns.org
# Expects Node in /opt/node, lego and nginx already installed (they are, for Aldi Stranding).
set -euo pipefail

DOMAIN="${1:?usage: server-setup.sh <subdomain>.duckdns.org}"
[[ "$DOMAIN" =~ ^[a-z0-9-]+\.duckdns\.org$ ]] || { echo "Domain must look like name.duckdns.org: $DOMAIN"; exit 1; }
APP=/opt/tendies-alert
ETC=/etc/tendies-alert
say() { printf '\n== %s\n' "$*"; }

[[ -x /opt/node/bin/node ]] || { echo "/opt/node/bin/node is missing. Deploy Aldi Stranding first or install Node 24 there."; exit 1; }

# 1. Mail settings (root-only). Written once as a template; you fill in the SMTP account.
install -d -m 700 "$ETC"
if [[ ! -f "$ETC/tendies-alert.env" ]]; then
  say "Writing mail settings template"
  umask 077
  cat > "$ETC/tendies-alert.env" <<CONF
PUBLIC_URL=https://$DOMAIN
# SMTP over implicit TLS (port 465). Fill these in, then re-run deploy.
SMTP_HOST=
SMTP_PORT=465
SMTP_USER=
SMTP_PASS=
# Sender shown in the inbox, e.g. Sub Sale Alert <alerts@your-domain>
MAIL_FROM=
CONF
fi
chmod 600 "$ETC/tendies-alert.env"
sed -i "s|^PUBLIC_URL=.*|PUBLIC_URL=https://$DOMAIN|" "$ETC/tendies-alert.env"

# Shared key Aldi Stranding uses to report sales to /api/notify. Made once, copied into its settings.
if ! grep -qE '^NOTIFY_TOKEN=.{24,}' "$ETC/tendies-alert.env"; then
  say "Generating the Aldi Stranding sale-report key"
  sed -i '/^NOTIFY_TOKEN=/d' "$ETC/tendies-alert.env"
  echo "NOTIFY_TOKEN=$(openssl rand -hex 24)" >> "$ETC/tendies-alert.env"
fi
NOTIFY_TOKEN=$(grep -E '^NOTIFY_TOKEN=' "$ETC/tendies-alert.env" | cut -d= -f2-)
if [[ -f /etc/supply-run/supply-run.env ]]; then
  if ! grep -qxF "TENDIES_TOKEN=$NOTIFY_TOKEN" /etc/supply-run/supply-run.env; then
    say "Giving Aldi Stranding the sale-report key"
    sed -i '/^TENDIES_TOKEN=/d; /^TENDIES_URL=/d' /etc/supply-run/supply-run.env
    { echo "TENDIES_URL=http://127.0.0.1:8140/api/notify"; echo "TENDIES_TOKEN=$NOTIFY_TOKEN"; } >> /etc/supply-run/supply-run.env
    systemctl try-restart supply-run.service || true
  fi
else
  echo "Aldi Stranding isn't installed here: it can't report sales until it is (then re-run this)."
fi

if [[ ! -f "$ETC/lego.env" ]]; then
  say "Writing certificate settings (reusing the existing DuckDNS token and lego account email)"
  umask 077
  { grep -E '^DUCKDNS_' /etc/lego/duckdns.env; grep -E '^LEGO_EMAIL=' /etc/supply-run/lego.env; } > "$ETC/lego.env"
fi
sed -i '/^ALERT_DOMAIN=/d' "$ETC/lego.env"
echo "ALERT_DOMAIN=$DOMAIN" >> "$ETC/lego.env"
chmod 600 "$ETC/lego.env"

# 2. HTTPS certificate via DNS-01 (no open port 80 needed)
if [[ ! -f "/etc/lego/certificates/$DOMAIN.crt" ]]; then
  say "Requesting certificate for $DOMAIN"
  ip=$(getent ahostsv4 "$DOMAIN" | awk 'NR==1{print $1}' || true)
  pub=$(curl -fsS -m 5 https://ifconfig.me || true)
  [[ -n "$ip" ]] || { echo "$DOMAIN does not resolve. Create it at duckdns.org first."; exit 1; }
  [[ "$ip" == "$pub" ]] || echo "Warning: $DOMAIN points to $ip, this server is $pub."
  ( set -a; . "$ETC/lego.env"; set +a
    lego --accept-tos --path /etc/lego --dns duckdns --dns.resolvers 1.1.1.1:53 \
      --email "$LEGO_EMAIL" --domains "$DOMAIN" run )
fi

# 3. systemd units
say "Installing services"
install -m 644 "$APP/deploy/tendies-alert.service" /etc/systemd/system/tendies-alert.service
install -m 644 "$APP/deploy/tendies-alert-cert-renew.service" /etc/systemd/system/tendies-alert-cert-renew.service
install -m 644 "$APP/deploy/tendies-alert-cert-renew.timer" /etc/systemd/system/tendies-alert-cert-renew.timer
systemctl daemon-reload
systemctl enable --now tendies-alert-cert-renew.timer
systemctl enable tendies-alert.service

if ! grep -qE '^SMTP_HOST=.+' "$ETC/tendies-alert.env"; then
  echo
  echo "Mail isn't set up yet, so the service is not started (it refuses to take signups it can't confirm)."
  echo "Fill in SMTP_* and MAIL_FROM:  sudo nano $ETC/tendies-alert.env"
  echo "then run deploy.sh again."
  exit 0
fi
systemctl restart tendies-alert.service

# 4. nginx site
say "Configuring nginx"
install -m 644 "$APP/deploy/tendies-alert-limits.conf" /etc/nginx/conf.d/tendies-alert-limits.conf
sed "s/ALERT_DOMAIN/$DOMAIN/g" "$APP/deploy/nginx-tendies-alert.conf" > /etc/nginx/sites-available/tendies-alert
ln -sf /etc/nginx/sites-available/tendies-alert /etc/nginx/sites-enabled/tendies-alert
if nginx -t; then
  systemctl reload nginx
else
  echo "nginx config test failed; removing the tendies-alert site so other sites keep working."
  rm -f /etc/nginx/sites-enabled/tendies-alert
  exit 1
fi

# 5. Health check
say "Checking"
for i in 1 2 3 4 5; do
  curl -fsS http://127.0.0.1:8140/api/health && break
  sleep 1
done
echo
systemctl --no-pager --lines=5 status tendies-alert.service | head -12
echo
echo "Done: https://$DOMAIN"
