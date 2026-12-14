import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, PENDING_DAYS, purgeStale } from './db.js';
import { createMailer } from './mail.js';
import { createAlerts, parseSale } from './alerts.js';

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(here, '../public');

/** Don't resend a confirmation email to the same pending address more often than this. */
const RESEND_MS = 10 * 60_000;
/** Signup attempts allowed per client address per window. nginx rate-limits too. */
const IP_LIMIT = 6;
const IP_WINDOW_MS = 15 * 60_000;

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
  '/sub.webp': ['sub.webp', 'image/webp'],
  '/confirm.html': ['confirm.html', 'text/html; charset=utf-8'],
  '/unsubscribe.html': ['unsubscribe.html', 'text/html; charset=utf-8'],
  '/link.js': ['link.js', 'text/javascript; charset=utf-8'],
  '/robots.txt': ['robots.txt', 'text/plain; charset=utf-8'],
};

/** Where the GitHub Pages copy of the page sends signups. Served from here, the page uses its own origin. */
export const PAGE_API = 'https://aldi-stranding.duckdns.org/tendies';
const NAME = 'Darren’s Magnificent Publix Chicken Tender Submarine Sandwich Discount Notification System';

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
};

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[a-z]{2,}$/i;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const newToken = () => randomBytes(32).toString('base64url');

export function normalizeEmail(v) {
  if (typeof v !== 'string') return null;
  const e = v.trim().toLowerCase();
  return e.length <= 254 && EMAIL_RE.test(e) ? e : null;
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The big ransom-note title, one scrap per word (styled in styles.css). */
const TITLE = NAME.split(' ').map((w) => `<span>${w}</span>`).join('');

/**
 * Fallback confirm/unsubscribe pages rendered here (for links in older emails, no-JS visitors and
 * one-click unsubscribe). Same look as the signup page. The usual ones are static, on GitHub Pages.
 */
function page(site, title, body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="light">
<title>${esc(title)} · Tendies Alert</title>
<link rel="icon" href="favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="styles.css">
</head>
<body class="goofy">
<main class="wrap">
<h1 class="title small">${TITLE}</h1>
<div class="ticket">
${body}
</div>
<p class="back"><a href="${esc(site)}">Back to the sub</a></p>
</main>
</body>
</html>`;
}


export function createApp({ db = openDb(), mailer = createMailer(), publicUrl = process.env.PUBLIC_URL, notifyToken = process.env.NOTIFY_TOKEN || '', allowOrigin = process.env.ALLOW_ORIGIN || '', siteUrl = process.env.SITE_URL || '' } = {}) {
  /** Origins allowed to post signups from the browser (the GitHub Pages site). */
  const ALLOW_ORIGINS = allowOrigin.split(',').map((o) => o.trim()).filter(Boolean);
  const base = (publicUrl || `http://localhost:${process.env.PORT || 8140}`).replace(/\/$/, '');
  /** The signup site (GitHub Pages in production); email links point at its confirm/unsubscribe pages. */
  const site = siteUrl || `${base}/`;
  const alerts = createAlerts({ db, mailer, base, site });
  const actionPage = (title, text, action, token, button) =>
    page(site, title, `<h2>${esc(title)}</h2>
<p>${esc(text)}</p>
<form method="post" action="${action}">
<input type="hidden" name="t" value="${esc(token)}">
<button type="submit">${esc(button)}</button>
</form>`);
  const notePage = (title, text) => page(site, title, `<h2>${esc(title)}</h2>\n<p>${esc(text)}</p>`);
  const MSG = {
    confirmed: ['You’re on the list!', 'You’ll get one email the week the chicken tender sub is on sale. Every alert has an unsubscribe link.'],
    expired: ['Link expired', 'This confirmation link has already been used or is too old. Sign up again to get a fresh one.'],
    unsubscribed: ['Unsubscribed', 'Your address has been deleted. No more alerts will be sent.'],
  };
  /** Aldi Stranding's key for /api/notify. No key set: the endpoint doesn't exist. */
  const notifyAllowed = (req) => {
    if (notifyToken.length < 24) return false;
    const got = Buffer.from(String(req.headers.authorization || '').replace(/^Bearer /, ''));
    const want = Buffer.from(notifyToken);
    return got.length === want.length && timingSafeEqual(got, want);
  };
  const files = Object.fromEntries(
    Object.entries(STATIC).map(([p, [file, type]]) => [p, { body: readFileSync(join(PUBLIC_DIR, file)), type }])
  );
  // Served from this server, the pages post to this server.
  for (const [p, f] of Object.entries(files)) {
    if (p === '/' || p.endsWith('.html')) f.body = Buffer.from(f.body.toString().replaceAll(PAGE_API, ''));
  }
  const hits = new Map();

  const q = {
    byEmail: db.prepare('SELECT * FROM subscribers WHERE email = ?'),
    byConfirm: db.prepare('SELECT * FROM subscribers WHERE confirm_token = ?'),
    byUnsub: db.prepare('SELECT * FROM subscribers WHERE unsub_token = ?'),
    insert: db.prepare('INSERT INTO subscribers (email, confirm_token, unsub_token) VALUES (?, ?, ?)'),
    sent: db.prepare("UPDATE subscribers SET confirm_sent_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?"),
    confirm: db.prepare("UPDATE subscribers SET confirmed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), confirm_token = NULL WHERE id = ?"),
    remove: db.prepare('DELETE FROM subscribers WHERE id = ?'),
  };

  function limited(ip) {
    const now = Date.now();
    const recent = (hits.get(ip) || []).filter((t) => now - t < IP_WINDOW_MS);
    recent.push(now);
    hits.set(ip, recent);
    if (hits.size > 10_000) hits.clear();
    return recent.length > IP_LIMIT;
  }

  async function sendConfirmation(row) {
    await mailer.send({
      to: row.email,
      // Written like a note from a person: Gmail's filter flagged the earlier, form-letter wording
      // ("Someone, hopefully you…", "Confirm here:", a store name next to a link) as spam-like.
      subject: 'Finish signing up for chicken tender sub alerts',
      text: [
        'Hi!',
        '',
        'Thanks for signing up for my chicken tender sub sale alerts. Click this link to turn them on:',
        '',
        `${site}confirm.html?t=${row.confirm_token}`,
        '',
        `If you didn't sign up, just ignore this. You won't get anything else, and your address is deleted in ${PENDING_DAYS} days.`,
        '',
        'Darren',
      ].join('\n'),
    });
    q.sent.run(row.id);
  }

  async function subscribe(body, ip) {
    if (limited(ip)) return [429, { status: 'error', message: 'Too many tries from this connection. Wait 15 minutes and try again.' }];
    // Hidden field people never see; bots fill it in. Pretend it worked.
    if (body.website) return [200, { status: 'pending' }];
    const email = normalizeEmail(body.email);
    if (!email) return [400, { status: 'error', message: 'That doesn’t look like an email address. Check for typos.' }];

    let row = q.byEmail.get(email);
    if (row?.confirmed_at) return [200, { status: 'already' }];
    if (row) {
      const last = row.confirm_sent_at ? Date.parse(row.confirm_sent_at) : 0;
      if (Date.now() - last > RESEND_MS) await sendConfirmation(row);
      return [200, { status: 'pending' }];
    }

    q.insert.run(email, newToken(), newToken());
    row = q.byEmail.get(email);
    try {
      await sendConfirmation(row);
    } catch (err) {
      console.error('confirmation email failed:', err.message);
      q.remove.run(row.id);
      return [502, { status: 'error', message: 'The confirmation email couldn’t be sent. Try again in a few minutes.' }];
    }
    return [200, { status: 'pending' }];
  }

  function readBody(req, limit = 8 * 1024) {
    return new Promise((res, rej) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) { rej(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => res(Buffer.concat(chunks).toString('utf8')));
      req.on('error', rej);
    });
  }

  handler.alerts = alerts;
  return handler;

  async function handler(req, res) {
    const send = (status, body, type = 'text/html; charset=utf-8', extra = {}) => {
      res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type, 'Cache-Control': 'no-store', ...extra });
      res.end(body);
    };
    const origin = req.headers.origin;
    const cors = origin && ALLOW_ORIGINS.includes(origin) ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {};
    const json = (status, obj) => send(status, JSON.stringify(obj), 'application/json; charset=utf-8', cors);

    try {
      const url = new URL(req.url, 'http://x');
      const path = url.pathname;
      const ip = req.headers['x-real-ip'] || req.socket.remoteAddress || '';

      if (req.method === 'OPTIONS' && /^\/api\/(subscribe|confirm|unsubscribe)$/.test(path)) {
        res.writeHead(204, { ...cors, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' });
        return res.end();
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        const f = files[path];
        if (f) return send(200, req.method === 'HEAD' ? '' : f.body, f.type, { 'Cache-Control': 'public, max-age=300' });
        if (path === '/api/health') return json(200, { ok: true });
        const t = url.searchParams.get('t') || '';
        if (path === '/confirm') {
          const row = TOKEN_RE.test(t) && q.byConfirm.get(t);
          if (!row) return send(404, notePage(...MSG.expired));
          // A button, not an automatic confirm: mail scanners open links without a person clicking them.
          return send(200, actionPage('One more click', `Confirm alerts for ${row.email}.`, 'confirm', t, 'Confirm my alert'));
        }
        if (path === '/unsubscribe') {
          const row = TOKEN_RE.test(t) && q.byUnsub.get(t);
          if (!row) return send(404, notePage('Already unsubscribed', 'This address isn’t on the list. Nothing more will be sent to it.'));
          return send(200, actionPage('Unsubscribe', `Stop alerts to ${row.email} and delete the address.`, 'unsubscribe', t, 'Unsubscribe and delete'));
        }
        return send(404, notePage('Not found', 'There’s nothing at this address.'));
      }

      if (req.method === 'POST') {
        const raw = await readBody(req);
        if (path === '/api/notify') {
          if (!notifyAllowed(req)) return json(404, { status: 'error', message: 'Not found.' });
          let body;
          try { body = JSON.parse(raw); } catch { return json(400, { status: 'error', message: 'Send JSON.' }); }
          const { sale, error } = parseSale(body);
          if (error) return json(400, { status: 'error', message: error });
          return json(202, { status: 'sending', subscribers: alerts.report(sale) });
        }
        if (path === '/api/subscribe') {
          const ctype = String(req.headers['content-type'] || '');
          // Plain form post: the page works without JavaScript, answering with a page instead of JSON.
          if (ctype.startsWith('application/x-www-form-urlencoded')) {
            const [status, out] = await subscribe(Object.fromEntries(new URLSearchParams(raw)), ip);
            const [title, text] = out.status === 'pending'
              ? ['Check your inbox', 'Click the link in the email we just sent to turn on the alert. It can take a few minutes, and may land in spam.']
              : out.status === 'already'
                ? ['Already signed up', 'That address is already on the list. You’ll get an email the week the sub is on sale.']
                : ['That didn’t work', out.message];
            return send(status, notePage(title, text));
          }
          if (!ctype.startsWith('application/json')) return json(415, { status: 'error', message: 'Send JSON.' });
          let body;
          try { body = JSON.parse(raw) || {}; } catch { return json(400, { status: 'error', message: 'Send JSON.' }); }
          const [status, out] = await subscribe(body, ip);
          return json(status, out);
        }
        // The GitHub Pages confirm/unsubscribe pages: JSON in, JSON out.
        if (path === '/api/confirm' || path === '/api/unsubscribe') {
          let body;
          try { body = JSON.parse(raw) || {}; } catch { return json(400, { status: 'error', message: 'Send JSON.' }); }
          const t = typeof body.t === 'string' ? body.t : '';
          if (path === '/api/confirm') {
            const row = TOKEN_RE.test(t) && q.byConfirm.get(t);
            if (!row) return json(404, { status: 'expired', title: MSG.expired[0], message: MSG.expired[1] });
            q.confirm.run(row.id);
            alerts.deliver();
            return json(200, { status: 'confirmed', title: MSG.confirmed[0], message: MSG.confirmed[1] });
          }
          const row = TOKEN_RE.test(t) && q.byUnsub.get(t);
          if (row) q.remove.run(row.id);
          return json(200, { status: 'unsubscribed', title: MSG.unsubscribed[0], message: MSG.unsubscribed[1] });
        }
        // Form posts from the fallback pages, and one-click unsubscribe (RFC 8058) from mail apps.
        const form = new URLSearchParams(raw);
        const t = form.get('t') || url.searchParams.get('t') || '';
        if (path === '/confirm') {
          const row = TOKEN_RE.test(t) && q.byConfirm.get(t);
          if (!row) return send(404, notePage(...MSG.expired));
          q.confirm.run(row.id);
          alerts.deliver(); // a sale that's already running goes out to them right away
          return send(200, notePage(...MSG.confirmed));
        }
        if (path === '/unsubscribe') {
          const row = TOKEN_RE.test(t) && q.byUnsub.get(t);
          if (row) q.remove.run(row.id);
          return send(200, notePage(...MSG.unsubscribed));
        }
      }
      return send(405, notePage('Not allowed', 'That request method isn’t supported here.'), 'text/html; charset=utf-8', { Allow: 'GET, HEAD, POST' });
    } catch (err) {
      if (err.status === 413) return json(413, { status: 'error', message: 'Request too large.' });
      console.error(err);
      return json(500, { status: 'error', message: 'Something went wrong on our end. Try again in a few minutes.' });
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const db = openDb();
  const mailer = createMailer();
  const port = Number(process.env.PORT || 8140);
  const host = process.env.HOST || '127.0.0.1';
  purgeStale(db);
  setInterval(() => purgeStale(db), 6 * 3600_000).unref();
  const app = createApp({ db, mailer });
  // Hourly retry for alerts a mail outage held back.
  setInterval(() => app.alerts.deliver(), 3600_000).unref();
  app.alerts.deliver();
  createServer(app).listen(port, host, () => {
    console.log(`tendies-alert on http://${host}:${port} (mail: ${mailer.mode})`);
  });
}
