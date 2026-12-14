// Confirm and unsubscribe pages: the code comes from the link in the email.
const form = document.getElementById('act');
const heading = document.getElementById('heading');
const text = document.getElementById('text');
const button = form.querySelector('button');
const t = new URLSearchParams(location.search).get('t') || '';
// Keep the code out of the address bar and browser history once it's read.
if (location.search) history.replaceState(null, '', location.pathname);

function show(title, message, done) {
  heading.textContent = title;
  text.textContent = message;
  if (done) button.remove();
  heading.tabIndex = -1;
  heading.focus();
}

if (!/^[A-Za-z0-9_-]{43}$/.test(t)) {
  show('Hmm, that link is broken', 'Open it straight from the email, or sign up again to get a new one.', true);
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Working…';
  try {
    const res = await fetch(form.action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ t }),
    });
    const data = await res.json().catch(() => ({}));
    if (data.title) return show(data.title, data.message, true);
    show('That didn’t work', data.message || 'Try again in a few minutes.', false);
  } catch {
    show('Couldn’t reach the server', 'Check your connection and try again.', false);
  }
  button.disabled = false;
  button.textContent = label;
});
