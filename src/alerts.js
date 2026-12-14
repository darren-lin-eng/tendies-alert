// Sale alerts: Aldi Stranding reports a chicken tender sub sale, every confirmed subscriber gets one email.

/** The ad's last day: its end time is midnight after it. */
const lastDay = (iso) => day(new Date(Date.parse(iso) - 1000).toISOString());
const day = (iso) => new Date(iso).toLocaleDateString('en-US', {
  weekday: 'short', month: 'short', day: 'numeric', timeZone: 'America/New_York',
});

/** Checks a sale report from Aldi Stranding. Returns the clean sale or an error message. */
export function parseSale(body) {
  const b = body && typeof body === 'object' ? body : {};
  const text = (v, max) => (typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null);
  const saleId = text(b.saleId, 200);
  const name = text(b.name, 200);
  const until = typeof b.until === 'string' && !Number.isNaN(Date.parse(b.until)) ? new Date(b.until).toISOString() : null;
  const price = b.price == null ? null : Number(b.price);
  const deal = b.deal == null ? null : text(b.deal, 120);
  const from = typeof b.from === 'string' && !Number.isNaN(Date.parse(b.from)) ? new Date(b.from).toISOString() : null;
  if (!saleId || !/^[\w:.-]+$/.test(saleId)) return { error: 'saleId is required (letters, digits, : . - _)' };
  if (!name) return { error: 'name is required' };
  if (!until) return { error: 'until must be a date' };
  if (Date.parse(until) <= Date.now()) return { error: 'that sale has already ended' };
  if (price != null && !(Number.isFinite(price) && price > 0 && price < 1000)) return { error: 'price must be a positive number' };
  return { sale: { saleId, name, price, deal, from, until } };
}

/** unsubUrl: the page people click (in the body); oneClickUrl: where mail apps POST (RFC 8058). */
export function alertMessage(sale, unsubUrl, oneClickUrl = unsubUrl) {
  // Everything below comes from the weekly ad as Aldi Stranding read it: name, price, savings, dates.
  const price = sale.price != null ? `$${sale.price.toFixed(2)}` : sale.deal || 'on sale';
  // The ad's savings line ("SAVE UP TO $3.00"), when there's also a price to show it next to.
  const deal = sale.price != null && sale.deal ? (/^save\b/i.test(sale.deal) ? sale.deal.toLowerCase() : sale.deal) : '';
  const upcoming = sale.from && Date.parse(sale.from) > Date.now();
  const when = upcoming ? `${day(sale.from)} through ${lastDay(sale.until)}` : `through ${lastDay(sale.until)}`;
  return {
    subject: `Chicken tender sub sale: ${price} ${when}`,
    text: [
      upcoming ? 'The Publix chicken tender sub goes on sale soon.' : 'The Publix chicken tender sub is on sale now.',
      '',
      `${sale.name}: ${price}${deal ? ` (${deal})` : ''}, ${when}.`,
      'Prices and dates can differ by region, so check your store\'s weekly ad.',
      '',
      `Unsubscribe: ${unsubUrl}`,
    ].join('\n'),
    headers: {
      'List-Unsubscribe': `<${oneClickUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  };
}

/**
 * Sends every running sale to every confirmed subscriber who hasn't had it yet, one email at a time.
 * Safe to call as often as you like: one run at a time, and a call during a run triggers one more pass.
 */
export function createAlerts({ db, mailer, base, site = `${base}/` }) {
  const pending = db.prepare(`
    SELECT s.sale_id, s.name, s.price, s.deal, s.from_at, s.until, u.id AS subscriber_id, u.email, u.unsub_token
      FROM sales s
      JOIN subscribers u ON u.confirmed_at IS NOT NULL
     WHERE s.until > strftime('%Y-%m-%dT%H:%M:%fZ','now')
       AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.sale_id = s.sale_id AND d.subscriber_id = u.id)
     ORDER BY s.created_at, u.id
     LIMIT 50`);
  const delivered = db.prepare('INSERT OR IGNORE INTO deliveries (sale_id, subscriber_id) VALUES (?, ?)');
  const upsert = db.prepare(`INSERT INTO sales (sale_id, name, price, deal, from_at, until) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(sale_id) DO UPDATE SET name = excluded.name, price = excluded.price, deal = excluded.deal, from_at = excluded.from_at, until = excluded.until`);

  let running = null;
  let again = false;

  async function run() {
    let failures = 0;
    for (;;) {
      const rows = pending.all();
      if (!rows.length) return;
      let progress = false;
      for (const r of rows) {
        try {
          const msg = alertMessage({ name: r.name, price: r.price, deal: r.deal, from: r.from_at, until: r.until }, `${site}unsubscribe.html?t=${r.unsub_token}`, `${base}/unsubscribe?t=${r.unsub_token}`);
          await mailer.send({ to: r.email, ...msg });
          delivered.run(r.sale_id, r.subscriber_id);
          progress = true;
        } catch (err) {
          failures++;
          console.error('sale alert failed:', err.message);
        }
      }
      // A mail server that keeps refusing: stop and let the next report or the hourly retry pick it up.
      if (!progress || failures >= 5) return;
    }
  }

  function deliver() {
    if (running) { again = true; return running; }
    running = run().finally(() => {
      running = null;
      if (again) { again = false; deliver(); }
    });
    return running;
  }

  /** Records a sale (a repeat report just updates it) and starts sending. */
  function report(sale) {
    upsert.run(sale.saleId, sale.name, sale.price, sale.deal, sale.from, sale.until);
    const waiting = db.prepare("SELECT count(*) AS n FROM subscribers WHERE confirmed_at IS NOT NULL").get().n;
    deliver();
    return waiting;
  }

  return { report, deliver };
}
