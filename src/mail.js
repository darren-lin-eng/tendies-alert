import { connect } from 'node:tls';
import { randomBytes } from 'node:crypto';

/**
 * Sends plain-text mail through an SMTP server over implicit TLS (port 465), with no dependencies.
 * Configure with SMTP_HOST, SMTP_PORT (default 465), SMTP_USER, SMTP_PASS and MAIL_FROM.
 * Without SMTP_HOST, outside production, messages are printed to the console instead (for local dev).
 */
export function createMailer(env = process.env) {
  const host = env.SMTP_HOST;
  if (!host) {
    if (env.NODE_ENV === 'production') throw new Error('SMTP_HOST is not set: refusing to start without a way to send mail');
    return {
      mode: 'log',
      async send(msg) {
        console.log(`\n--- mail (not sent: no SMTP_HOST) ---\nTo: ${msg.to}\nSubject: ${msg.subject}\n\n${msg.text}\n---`);
      },
    };
  }
  const cfg = {
    host,
    port: Number(env.SMTP_PORT || 465),
    user: env.SMTP_USER || '',
    pass: env.SMTP_PASS || '',
    from: env.MAIL_FROM || env.SMTP_USER,
  };
  if (!cfg.from) throw new Error('MAIL_FROM is not set');
  return { mode: 'smtp', send: (msg) => smtpSend(cfg, msg) };
}

const noBreaks = (s) => {
  if (/[\r\n]/.test(s)) throw new Error('header value contains a line break');
  return s;
};
const bare = (addr) => (addr.match(/<([^>]+)>/)?.[1] ?? addr).trim();

export function buildMessage({ from, to, subject, text, headers = {} }) {
  const domain = bare(from).split('@')[1] || 'localhost';
  const lines = [
    `From: ${noBreaks(from)}`,
    `To: ${noBreaks(to)}`,
    `Subject: ${noBreaks(subject)}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${randomBytes(12).toString('hex')}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    ...Object.entries(headers).map(([k, v]) => `${noBreaks(k)}: ${noBreaks(v)}`),
    '',
    // Normalize line endings and dot-stuff lines that start with "." (RFC 5321 4.5.2).
    ...text.replace(/\r?\n/g, '\n').split('\n').map((l) => (l.startsWith('.') ? `.${l}` : l)),
  ];
  return lines.join('\r\n');
}

function smtpSend(cfg, msg) {
  return new Promise((resolvePromise, reject) => {
    const socket = connect({ host: cfg.host, port: cfg.port, servername: cfg.host });
    socket.setTimeout(20_000, () => socket.destroy(new Error('SMTP timeout')));
    socket.setEncoding('utf8');

    let buf = '';
    let waiting = null;
    const lines = [];
    socket.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        lines.push(line);
        // A reply ends on a line whose code is followed by a space (multi-line replies use "250-").
        if (/^\d{3}(?: |$)/.test(line) && waiting) {
          const reply = lines.splice(0).join('\n');
          const w = waiting;
          waiting = null;
          w(reply);
        }
      }
    });
    socket.on('error', reject);

    const read = () => new Promise((r) => { waiting = r; });
    const expect = async (codes, command) => {
      if (command != null) socket.write(`${command}\r\n`);
      const reply = await read();
      const code = Number(reply.split('\n').at(-1).slice(0, 3));
      if (!codes.includes(code)) throw new Error(`SMTP ${command?.split(' ')[0] ?? 'greeting'} failed: ${reply}`);
      return reply;
    };

    (async () => {
      await expect([220]);
      await expect([250], `EHLO ${bare(cfg.from).split('@')[1] || 'localhost'}`);
      if (cfg.user) {
        const token = Buffer.from(`\0${cfg.user}\0${cfg.pass}`).toString('base64');
        await expect([235], `AUTH PLAIN ${token}`);
      }
      await expect([250], `MAIL FROM:<${noBreaks(bare(cfg.from))}>`);
      await expect([250, 251], `RCPT TO:<${noBreaks(bare(msg.to))}>`);
      await expect([354], 'DATA');
      await expect([250], `${buildMessage({ ...msg, from: cfg.from })}\r\n.`);
      socket.write('QUIT\r\n');
      socket.end();
    })().then(resolvePromise, (err) => { socket.destroy(); reject(err); });
  });
}
