#!/usr/bin/env bash
# Runs ON THE SERVER. Asks for the Gmail address and app password (typed by you, hidden),
# saves them to the root-only settings file, then finishes setup (starts the service, turns on nginx).
#   ssh -t ubuntu@10.66.66.1 "sudo bash /opt/tendies-alert/deploy/set-mail.sh"
set -euo pipefail

ENV=/etc/tendies-alert/tendies-alert.env
[[ $EUID -eq 0 ]] || { echo "Run it with sudo."; exit 1; }
[[ -f $ENV ]] || { echo "$ENV is missing. Run deploy.sh first."; exit 1; }

read -rp "Gmail address to send alerts from: " addr
[[ "$addr" =~ ^[^@[:space:]]+@[^@[:space:]]+\.[A-Za-z]+$ ]] || { echo "That doesn't look like an email address."; exit 1; }
read -rsp "Gmail app password (hidden while you type): " pass
echo
pass="${pass// /}"
[[ "$pass" =~ ^[A-Za-z]{16}$ ]] || { echo "Gmail app passwords are 16 letters. Nothing was saved."; exit 1; }

umask 077
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
grep -vE '^(SMTP_HOST|SMTP_PORT|SMTP_USER|SMTP_PASS|MAIL_FROM)=' "$ENV" > "$tmp" || true
{
  echo "SMTP_HOST=smtp.gmail.com"
  echo "SMTP_PORT=465"
  echo "SMTP_USER=$addr"
  echo "SMTP_PASS=$pass"
  echo "MAIL_FROM=Tendies Alert <$addr>"
} >> "$tmp"
install -m 600 "$tmp" "$ENV"
unset pass
echo "Saved. Finishing setup..."
bash "$(dirname "$0")/server-setup.sh"
