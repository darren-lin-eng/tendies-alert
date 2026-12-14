// Sends the signup without a page reload and shows the result under the field.
const form = document.getElementById('signup');
const input = document.getElementById('email');
const button = form.querySelector('button');
const status = document.getElementById('status');

function show(state, text) {
  status.dataset.state = state;
  status.textContent = text;
  if (state === 'error') input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const email = input.value.trim();
  if (!email || !input.checkValidity()) {
    show('error', 'Enter an email address, like name@gmail.com.');
    input.focus();
    return;
  }

  button.disabled = true;
  button.textContent = 'Sending…';
  show('', '');
  try {
    const res = await fetch(form.action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, website: form.website.value }),
    });
    const data = await res.json().catch(() => ({}));
    if (data.status === 'subscribed') {
      show('pending', data.saleNow
        ? `You’re on the list! The sub is on sale right now, so this week’s alert is on its way to ${email}.`
        : `You’re on the list! ${email} gets an email the week the chicken tender sub is on sale.`);
      form.reset();
    } else if (data.status === 'pending') {
      // A server still on the old confirm-by-email flow (e.g. mid-deploy).
      show('pending', `Check your inbox. Click the link sent to ${email} to turn on the alert.`);
      form.reset();
    } else if (data.status === 'already') {
      show('already', `${email} is already signed up. You’ll get an email the week the sub is on sale.`);
    } else {
      show('error', data.message || 'Something went wrong. Try again in a few minutes.');
    }
  } catch {
    show('error', 'Couldn’t reach the server. Check your connection and try again.');
  } finally {
    button.disabled = false;
    button.textContent = 'Alert me';
  }
});
