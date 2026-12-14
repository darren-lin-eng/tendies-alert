# Darren's Magnificent Publix Chicken Tender Submarine Sandwich Discount Notification System (tendies-alert)

A one-page signup for an email when the Publix chicken tender sub goes on sale. Aldi Stranding spots the sale in the weekly ad and tells this app, which emails everyone on the list. Independent; not affiliated with Publix.

- `public/`: the page (`index.html`, `styles.css`, `app.js`). Works without JavaScript too.
- `src/server.js`: Node HTTP server, no dependencies. Serves the page and handles signup and unsubscribe.
- `src/db.js`: SQLite (`node:sqlite`): `subscribers`, `sales` and `deliveries` (who got which sale).
- `src/alerts.js`: takes sale reports and emails every subscriber once per sale.
- `src/mail.js`: minimal SMTP client (implicit TLS, port 465). Without `SMTP_HOST` in development, mail is printed to the console.
- `deploy/`: systemd unit, nginx site and scripts for the Oracle server (same pattern as Aldi Stranding).

## How signups work

1. `POST /api/subscribe` with `{ "email": "..." }` puts the address straight on the list: there is no confirmation email (the owner's choice, so anyone can add any address; every alert has a one-click unsubscribe). Answers `subscribed` (with `saleNow: true` if a sale is running, which is then emailed to them right away), `already`, or an error message.
2. `/unsubscribe?t=…` (and `unsubscribe.html` on GitHub Pages) shows a button that deletes the row. `POST /unsubscribe?t=…` also works as RFC 8058 one-click unsubscribe for mail apps.
3. Per-IP limits in the app and in nginx, plus a honeypot field.
4. Signups used to need confirming: `/confirm` and `confirm.html` still work for links in emails sent before that changed.


## Run locally

```sh
npm test
npm run dev        # http://127.0.0.1:8140, emails print to the console instead of being sent
```

Node 22.13 or newer. The database goes to `data/tendies-alert.db` (ignored by git); set `DB_PATH` to move it.

## Where it runs

- **The page**: GitHub Pages, from the `gh-pages` branch (a copy of `public/`): https://darren-lin-eng.github.io/tendies-alert/
- **The service**: the Oracle server on 127.0.0.1:8140, public at https://aldi-stranding.duckdns.org/tendies/ through Aldi Stranding's nginx site (no domain or certificate of its own). The page posts signups there (CORS allows only the GitHub Pages origin); unsubscribe links in the emails point at the GitHub Pages unsubscribe page, which posts there.

## Deploy

1. With WireGuard on: `bash deploy/deploy.sh` (deploy Aldi Stranding first: its nginx site includes `/etc/nginx/snippets/tendies-alert-locations*.conf`).
2. The first run writes `/etc/tendies-alert/tendies-alert.env` (root-only) and stops until mail is set. Run `ssh -t ubuntu@10.66.66.1 "sudo bash /opt/tendies-alert/deploy/set-mail.sh"`: it asks for the Gmail address and app password (hidden), saves them and finishes setup. In production the server refuses to start without SMTP.
3. Page changes: copy `public/` to the `gh-pages` branch and push.

Secrets live only on the server. Never commit `.env` files or the database.

## Sale alerts from Aldi Stranding

Aldi Stranding (`supply-run/server/src/tendies.js`) looks for the chicken tender sub in the Publix ad and posts one report per ad week: after each weekly-ad reload, 30 seconds after it starts, and every hour (a sale already reported is skipped, so this catches up if tendies-alert was down):

```
POST http://127.0.0.1:8140/api/notify
Authorization: Bearer <NOTIFY_TOKEN>
{ "saleId": "publix-chicken-tender-sub:<ad end>", "name": "...", "price": 8.99, "deal": null, "from": "<ISO>", "until": "<ISO>" }
```

This app answers 202 and emails every subscriber who hasn't had that sale yet. The email is written from the report: sub name, price, the ad's savings line and the sale dates ("Chicken tender sub sale: $8.99 through Wed, Dec 16"), each with an unsubscribe link and one-click `List-Unsubscribe` headers. Repeat reports send nothing new. Someone who signs up during a sale gets it right away. Failed sends are retried hourly.

`/api/notify` is a 404 without the key, and nginx blocks it from the internet, so only Aldi Stranding on the same server can reach it. `server-setup.sh` generates `NOTIFY_TOKEN` once and copies it into Aldi Stranding's settings as `TENDIES_URL` and `TENDIES_TOKEN`.
