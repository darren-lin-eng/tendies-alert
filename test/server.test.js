import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { openDb } from '../src/db.js';
import { buildMessage } from '../src/mail.js';
import { createApp, normalizeEmail } from '../src/server.js';

async function start({ failMail = false, notifyToken = '' } = {}) {
  const db = openDb(':memory:');
  const sent = [];
  const mailer = {
    mode: 'test',
    async send(msg) { if (failMail) throw new Error('smtp down'); sent.push(msg); },
  };
  const server = createServer(createApp({ db, mailer, publicUrl: 'https://alerts.test', notifyToken }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, ip = '10.0.0.1', extra = {}) => fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Real-IP': ip, ...extra },
    body: JSON.stringify(body),
  });
  const form = (path, fields) => fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
  return { db, sent, base, post, form, close: () => server.close() };
}

const settle = () => new Promise((r) => setTimeout(r, 50));
const tokenFrom = (text, path) => text.match(new RegExp(`${path}(?:\\.html)?\\?t=([A-Za-z0-9_-]+)`))[1];

test('normalizes and validates addresses', () => {
  assert.equal(normalizeEmail('  Pat@Mail.COM '), 'pat@mail.com');
  assert.equal(normalizeEmail('not-an-email'), null);
  assert.equal(normalizeEmail('a@b'), null);
  assert.equal(normalizeEmail('x@y.com\r\nBcc: z@q.com'), null);
  assert.equal(normalizeEmail(42), null);
});

test('signup, confirm, already, unsubscribe', async (t) => {
  const app = await start();
  t.after(app.close);

  let res = await app.post('/api/subscribe', { email: 'Pat@Mail.com' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: 'pending' });
  assert.equal(app.sent.length, 1);
  assert.equal(app.sent[0].to, 'pat@mail.com');
  const confirm = tokenFrom(app.sent[0].text, '/confirm');

  // Asking again right away doesn't send a second email.
  res = await app.post('/api/subscribe', { email: 'pat@mail.com' });
  assert.deepEqual(await res.json(), { status: 'pending' });
  assert.equal(app.sent.length, 1);

  // Opening the link shows a button; it doesn't confirm by itself.
  res = await fetch(`${app.base}/confirm?t=${confirm}`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Confirm my alert/);
  assert.equal(app.db.prepare('SELECT confirmed_at FROM subscribers').get().confirmed_at, null);

  res = await app.form('/confirm', { t: confirm });
  assert.match(await res.text(), /on the list/);
  assert.ok(app.db.prepare('SELECT confirmed_at FROM subscribers').get().confirmed_at);

  // The link only works once.
  res = await fetch(`${app.base}/confirm?t=${confirm}`);
  assert.equal(res.status, 404);

  res = await app.post('/api/subscribe', { email: 'pat@mail.com' });
  assert.deepEqual(await res.json(), { status: 'already' });

  const unsub = app.db.prepare('SELECT unsub_token FROM subscribers').get().unsub_token;
  res = await fetch(`${app.base}/unsubscribe?t=${unsub}`);
  assert.match(await res.text(), /Unsubscribe and delete/);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM subscribers').get().n, 1);

  // One-click unsubscribe (RFC 8058) posts to the URL with the token in the query.
  res = await fetch(`${app.base}/unsubscribe?t=${unsub}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'List-Unsubscribe=One-Click',
  });
  assert.equal(res.status, 200);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM subscribers').get().n, 0);
});

test('rejects bad input and bots', async (t) => {
  const app = await start();
  t.after(app.close);

  let res = await app.post('/api/subscribe', { email: 'nope' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).status, 'error');

  res = await app.post('/api/subscribe', { email: 'bot@spam.com', website: 'http://x' }, '10.0.0.2');
  assert.deepEqual(await res.json(), { status: 'pending' });
  assert.equal(app.sent.length, 0);

  res = await fetch(`${app.base}/api/subscribe`, { method: 'POST', body: 'x', headers: { 'Content-Type': 'text/plain' } });
  assert.equal(res.status, 415);

  for (let i = 0; i < 6; i++) await app.post('/api/subscribe', { email: `a${i}@b.com` }, '10.0.0.9');
  res = await app.post('/api/subscribe', { email: 'a9@b.com' }, '10.0.0.9');
  assert.equal(res.status, 429);
});

test('mail failure removes the row and says so', async (t) => {
  const app = await start({ failMail: true });
  t.after(app.close);
  const res = await app.post('/api/subscribe', { email: 'pat@mail.com' });
  assert.equal(res.status, 502);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM subscribers').get().n, 0);
});

test('works without JavaScript', async (t) => {
  const app = await start();
  t.after(app.close);
  const res = await app.form('/api/subscribe', { email: 'pat@mail.com', website: '' });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Check your inbox/);
});

test('serves the page with security headers', async (t) => {
  const app = await start();
  t.after(app.close);
  const res = await fetch(app.base + '/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
  assert.match(await res.text(), /Magnificent/);
});

test('builds a dot-stuffed message and rejects header injection', () => {
  const m = buildMessage({ from: 'Alerts <a@b.com>', to: 'c@d.com', subject: 'Hi', text: 'one\n.two' });
  assert.match(m, /\r\n\.\.two$/);
  assert.throws(() => buildMessage({ from: 'a@b.com', to: 'c@d.com\r\nBcc: e@f.com', subject: 'x', text: '' }));
});

test('Aldi Stranding sale reports email confirmed subscribers once', async (t) => {
  const key = 'k'.repeat(32);
  const app = await start({ notifyToken: key });
  t.after(app.close);
  const auth = { Authorization: `Bearer ${key}` };
  const until = new Date(Date.now() + 5 * 86400_000).toISOString();
  const sale = { saleId: 'publix-chicken-tender-sub:' + until, name: 'Chicken Tender Sub', price: 8.99, until };

  // Without the key the endpoint doesn't exist.
  let res = await app.post('/api/notify', sale);
  assert.equal(res.status, 404);
  res = await app.post('/api/notify', sale, '10.0.0.1', { Authorization: 'Bearer wrong' });
  assert.equal(res.status, 404);
  res = await app.post('/api/notify', { ...sale, until: '2001-01-01T00:00:00Z' }, '10.0.0.1', auth);
  assert.equal(res.status, 400);

  // One confirmed and one unconfirmed subscriber.
  await app.post('/api/subscribe', { email: 'yes@mail.com' }, '10.0.1.1');
  await app.form('/confirm', { t: tokenFrom(app.sent[0].text, '/confirm') });
  await app.post('/api/subscribe', { email: 'maybe@mail.com' }, '10.0.1.2');
  app.sent.length = 0;

  res = await app.post('/api/notify', sale, '10.0.0.1', auth);
  assert.equal(res.status, 202);
  await settle();
  assert.equal(app.sent.length, 1);
  assert.equal(app.sent[0].to, 'yes@mail.com');
  assert.match(app.sent[0].subject, /\$8\.99/);
  assert.match(app.sent[0].text, /https:\/\/alerts\.test\/unsubscribe\.html\?t=/);
  assert.match(app.sent[0].headers['List-Unsubscribe'], /^<https:\/\/alerts\.test\/unsubscribe\?t=/);

  // Reported again: nobody gets it twice.
  await app.post('/api/notify', sale, '10.0.0.1', auth);
  await settle();
  assert.equal(app.sent.length, 1);

  // Someone who confirms mid-sale gets the running sale.
  const confirm = app.db.prepare("SELECT confirm_token FROM subscribers WHERE email = 'maybe@mail.com'").get().confirm_token;
  await app.form('/confirm', { t: confirm });
  await settle();
  assert.equal(app.sent.length, 2);
  assert.equal(app.sent[1].to, 'maybe@mail.com');
});

test('allows signups from the GitHub Pages origin only, and the page posts locally when served here', async (t) => {
  process.env.ALLOW_ORIGIN = 'https://darren-lin-eng.github.io';
  const app = await start();
  t.after(() => { app.close(); delete process.env.ALLOW_ORIGIN; });
  let res = await fetch(app.base + '/api/subscribe', { method: 'OPTIONS', headers: { Origin: 'https://darren-lin-eng.github.io' } });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://darren-lin-eng.github.io');
  res = await app.post('/api/subscribe', { email: 'pat@mail.com' }, '10.0.2.1', { Origin: 'https://evil.test' });
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  const html = await (await fetch(app.base + '/')).text();
  assert.match(html, /action="\/api\/subscribe"/);
});

test('emails link to the site pages, which confirm and unsubscribe through JSON', async (t) => {
  const app = await start();
  t.after(app.close);
  await app.post('/api/subscribe', { email: 'pat@mail.com' }, '10.0.3.1');
  assert.match(app.sent[0].text, /https:\/\/alerts\.test\/confirm\.html\?t=/);
  assert.doesNotMatch(app.sent[0].text, /affiliated/);
  const confirm = tokenFrom(app.sent[0].text, '/confirm');

  let res = await app.post('/api/confirm', { t: confirm });
  assert.equal((await res.json()).status, 'confirmed');
  res = await app.post('/api/confirm', { t: confirm });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).status, 'expired');

  const unsub = app.db.prepare('SELECT unsub_token FROM subscribers').get().unsub_token;
  res = await app.post('/api/unsubscribe', { t: unsub });
  assert.equal((await res.json()).status, 'unsubscribed');
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM subscribers').get().n, 0);

  // The static pages are served locally too, posting to this server.
  const html = await (await fetch(app.base + '/confirm.html')).text();
  assert.match(html, /action="\/api\/confirm"/);
  // Fallback pages share the signup page's look.
  assert.match(await (await fetch(app.base + '/confirm?t=' + 'x'.repeat(43))).text(), /class="goofy"/);
});

test('alert emails are filled in from the ad: name, price, savings and dates', async () => {
  const { alertMessage } = await import('../src/alerts.js');
  const now = Date.now();
  const until = new Date(now + 3 * 864e5).toISOString();
  const running = alertMessage({ name: 'Publix Hot Honey Chicken Tender Sub', price: 8.99, deal: 'SAVE UP TO $3.00', from: new Date(now - 864e5).toISOString(), until }, 'https://x/u');
  assert.match(running.subject, /^Chicken tender sub sale: \$8\.99 through \w{3}, \w{3} \d{1,2}$/);
  assert.match(running.text, /is on sale now/);
  assert.match(running.text, /Publix Hot Honey Chicken Tender Sub: \$8\.99 \(save up to \$3\.00\), through /);

  const soon = alertMessage({ name: 'Publix Chicken Tender Sub', price: null, deal: 'BOGO', from: new Date(now + 864e5).toISOString(), until }, 'https://x/u');
  assert.match(soon.subject, /^Chicken tender sub sale: BOGO \w{3}, \w{3} \d{1,2} through /);
  assert.match(soon.text, /goes on sale soon/);
  assert.doesNotMatch(soon.text, /\(BOGO\)/);
});
