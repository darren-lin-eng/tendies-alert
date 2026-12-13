# Sub Sale Alert (tendies-alert)

A one-page signup for an email when the Publix chicken tender sub goes on sale. Independent; not affiliated with Publix.

- `public/`: the page (`index.html`, `styles.css`, `app.js`). Works without JavaScript too.
- `src/server.js`: Node HTTP server, no dependencies. Serves the page and handles signup, confirm and unsubscribe.
- `src/db.js`: SQLite (`node:sqlite`), one `subscribers` table.
- `src/mail.js`: minimal SMTP client (implicit TLS, port 465). Without `SMTP_HOST` in development, mail is printed to the console.
- `deploy/`: systemd unit, nginx site and scripts for the Oracle server (same pattern as Aldi Stranding).

## How signups work

1. `POST /api/subscribe` with `{ "email": "..." }` stores the address as unconfirmed and emails a confirmation link. Answers `pending`, `already` (confirmed before) or an error message.
2. `/confirm?t=…` shows a button; clicking it confirms (a button so mail scanners opening the link don't confirm for people).
3. `/unsubscribe?t=…` shows a button that deletes the row. `POST /unsubscribe?t=…` also works as RFC 8058 one-click unsubscribe for mail apps.
4. Unconfirmed rows are deleted after 7 days. Confirmation mail to a pending address is resent at most every 10 minutes. Per-IP limits in the app and in nginx, plus a honeypot field.

Only confirmed rows (`confirmed_at IS NOT NULL`) should ever get alerts. Each alert should include `PUBLIC_URL/unsubscribe?t=<unsub_token>` in the body and in `List-Unsubscribe` / `List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers.

## Run locally

```sh
npm test
npm run dev        # http://127.0.0.1:8140, confirmation links print to the console
```

Node 22.13 or newer. The database goes to `data/tendies-alert.db` (ignored by git); set `DB_PATH` to move it.

## Deploy

1. Create a DuckDNS subdomain pointing at the server.
2. With WireGuard on: `bash deploy/deploy.sh <name>.duckdns.org`
3. The first run writes `/etc/tendies-alert/tendies-alert.env` (root-only) and stops. Fill in `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS` and `MAIL_FROM` for an SMTP account that allows port 465, then run the deploy again. In production the server refuses to start without SMTP.

Secrets live only on the server. Never commit `.env` files or the database.

## Not built yet

Sending the sale alerts themselves: something (e.g. the Aldi Stranding weekly-ad check) needs to notice the sale and email confirmed subscribers once per sale.
