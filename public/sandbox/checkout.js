'use strict';
/* Page de paiement hébergée de la passerelle de test. */
(() => {
  const card = document.querySelector('.pay-card[data-session]');
  if (!card) return;
  const sessionId = card.dataset.session;
  const forms = [...card.querySelectorAll('.pay-form')];

  async function post(path, body) {
    const res = await fetch(`/sandbox/checkout/${encodeURIComponent(sessionId)}/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (data.details?.redirect) { location.assign(data.details.redirect); }
      throw new Error(data.error || 'Erreur inattendue, merci de réessayer.');
    }
    return data;
  }

  // Onglets carte / Mobile Money
  card.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => {
    card.querySelectorAll('.tab').forEach((t) => {
      const active = t === tab;
      t.classList.toggle('is-active', active);
      t.setAttribute('aria-selected', String(active));
    });
    forms.forEach((f) => { f.hidden = f.dataset.method !== tab.dataset.tab; });
  }));

  // Mise en forme de la saisie
  const number = card.querySelector('input[name="number"]');
  number.addEventListener('input', () => {
    number.value = number.value.replace(/\D/g, '').slice(0, 19).replace(/(\d{4})(?=\d)/g, '$1 ');
  });
  const expiry = card.querySelector('input[name="expiry"]');
  expiry.addEventListener('input', () => {
    const d = expiry.value.replace(/\D/g, '').slice(0, 4);
    expiry.value = d.length > 2 ? `${d.slice(0, 2)}/${d.slice(2)}` : d;
  });
  card.querySelectorAll('[data-card]').forEach((chip) => chip.addEventListener('click', () => {
    number.value = chip.dataset.card.replace(/(\d{4})(?=\d)/g, '$1 ');
    const next = new Date(); next.setFullYear(next.getFullYear() + 3);
    expiry.value = `${String(next.getMonth() + 1).padStart(2, '0')}/${String(next.getFullYear()).slice(2)}`;
    card.querySelector('input[name="cvc"]').value = '123';
  }));

  function showSuccess(redirect) {
    forms.forEach((f) => { f.hidden = true; });
    card.querySelector('.tabs').hidden = true;
    card.querySelector('.cancel').hidden = true;
    const box = document.createElement('div');
    box.className = 'success';
    const tick = document.createElement('div');
    tick.className = 'tick';
    tick.textContent = '✓';
    const title = document.createElement('h1');
    title.textContent = 'Paiement accepté';
    const text = document.createElement('p');
    text.textContent = 'Redirection vers la boutique…';
    box.append(tick, title, text);
    card.querySelector('.pay-head').after(box);
    setTimeout(() => location.assign(redirect), 1200);
  }

  forms.forEach((form) => form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const error = form.querySelector('.error');
    const info = form.querySelector('.info');
    const button = form.querySelector('.btn-pay');
    const label = button.textContent;
    error.hidden = true;
    button.disabled = true;
    button.textContent = 'Traitement…';
    const body = { method: form.dataset.method, ...Object.fromEntries(new FormData(form)) };
    try {
      const result = await post('pay', body);
      if (result.status === 'succeeded') return showSuccess(result.redirect);
      if (result.status === 'otp_required') {
        form.querySelector('.otp').hidden = false;
        form.querySelector('input[name="otp"]').focus();
        info.textContent = result.message;
        info.hidden = false;
        button.disabled = false;
        button.textContent = 'Valider le paiement';
        return undefined;
      }
      error.textContent = result.message;
      error.hidden = false;
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
    }
    button.disabled = false;
    button.textContent = label;
    return undefined;
  }));

  card.querySelector('.cancel').addEventListener('click', async () => {
    try {
      const result = await post('cancel', {});
      location.assign(result.redirect);
    } catch (err) {
      const error = forms.find((f) => !f.hidden).querySelector('.error');
      error.textContent = err.message;
      error.hidden = false;
    }
  });
})();
