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
# Shows a * per character so you can see it's taking input. Typing or pasting both work; Backspace too.
ask_password() {
  local c
  pass=''
  printf 'Gmail app password (shows * as you type, then press Enter): '
  while IFS= read -rsn1 c; do
    [[ -z $c ]] && break                     # Enter
    if [[ $c == $'\x7f' || $c == $'\b' ]]; then  # Backspace
      if [[ -n $pass ]]; then pass=${pass%?}; printf '\b \b'; fi
      continue
    fi
    pass+=$c
    printf '*'
  done
  echo
  pass="${pass// /}"
}
for try in 1 2 3; do
  ask_password
  [[ "$pass" =~ ^[A-Za-z]{16}$ ]] && break
  echo "Got ${#pass} letters; Gmail app passwords have 16. Try again."
  [[ $try == 3 ]] && { echo "Nothing was saved."; exit 1; }
done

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
