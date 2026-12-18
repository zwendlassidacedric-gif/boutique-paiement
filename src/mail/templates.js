'use strict';
const { escapeHtml } = require('../util');
const { formatMoney } = require('../money');

/**
 * Modèles des e-mails transactionnels, en français.
 * HTML « à l'ancienne » (tableaux + styles en ligne) : c'est ce que les messageries
 * (Gmail, Outlook, Yahoo, applis mobiles) affichent de façon fiable. Chaque e-mail a
 * aussi une version texte. Toutes les données venant des clients sont échappées.
 */

const C = {
  ink: '#1f1d1a', muted: '#6d665d', paper: '#faf7f2', card: '#ffffff', line: '#e7dfd3',
  accent: '#b4532a', accentSoft: '#f6e6dc', ok: '#2f7a55', okSoft: '#e3f1e9',
};
const SERIF = "Georgia, 'Times New Roman', serif";
const SANS = "-apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

const e = escapeHtml;
const oneLine = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ').trim();

function countryName(code) {
  try { return new Intl.DisplayNames(['fr'], { type: 'region' }).of(code) || code; } catch { return code; }
}

function helpers(config, order) {
  const money = (minor) => formatMoney(minor, order.currency, config.locale);
  const date = (iso) => (iso ? new Date(iso).toLocaleString('fr-FR', {
    timeZone: config.timeZone, day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
  }) : '');
  const trackUrl = `${config.baseUrl}/commande?id=${encodeURIComponent(order.id)}`;
  const firstName = oneLine(order.customer_name).split(/\s+/)[0] || '';
  const addressLines = [
    order.customer_name,
    order.address_line,
    [order.postal_code, order.city].filter(Boolean).join(' '),
    countryName(order.country),
  ].filter(Boolean);
  return { money, date, trackUrl, firstName, addressLines };
}

// ---------------------------------------------------------------- briques HTML

function layout(config, { preheader, title, body, footer }) {
  return `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${e(title)}</title>
</head>
<body style="margin:0;padding:0;background:${C.paper};-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${e(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.paper};">
<tr><td align="center" style="padding:28px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;">
<tr><td style="padding:0 8px 18px;font:600 22px/1.2 ${SERIF};color:${C.ink};">${e(config.shopName)}</td></tr>
<tr><td style="background:${C.card};border:1px solid ${C.line};border-radius:14px;padding:32px 28px;font:16px/1.55 ${SANS};color:${C.ink};">
${body}
</td></tr>
<tr><td style="padding:18px 8px 0;font:13px/1.5 ${SANS};color:${C.muted};">${footer}</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

const h1 = (text) => `<h1 style="margin:0 0 12px;font:600 26px/1.2 ${SERIF};color:${C.ink};">${e(text)}</h1>`;
const p = (html, style = '') => `<p style="margin:0 0 16px;${style}">${html}</p>`;
const h2 = (text) => `<h2 style="margin:28px 0 10px;font:600 13px/1.3 ${SANS};letter-spacing:.06em;text-transform:uppercase;color:${C.muted};">${e(text)}</h2>`;

function button(url, label) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 8px;"><tr>
<td style="border-radius:999px;background:${C.accent};">
<a href="${e(url)}" style="display:inline-block;padding:13px 26px;font:600 15px/1 ${SANS};color:#ffffff;text-decoration:none;border-radius:999px;">${e(label)}</a>
</td></tr></table>`;
}

function badge(text, tone = 'ok') {
  const [fg, bg] = tone === 'ok' ? [C.ok, C.okSoft] : [C.accent, C.accentSoft];
  return `<span style="display:inline-block;padding:4px 10px;border-radius:999px;background:${bg};color:${fg};font:600 13px/1.4 ${SANS};">${e(text)}</span>`;
}

function itemsTable(order, items, money) {
  const rows = items.map((it) => `<tr>
<td style="padding:10px 0;border-bottom:1px solid ${C.line};">${e(it.name)}<br><span style="color:${C.muted};font-size:14px;">${it.quantity} × ${e(money(it.unit_price))}</span></td>
<td align="right" style="padding:10px 0;border-bottom:1px solid ${C.line};white-space:nowrap;vertical-align:top;">${e(money(it.line_total))}</td>
</tr>`).join('');
  const total = (label, value, strong) => `<tr>
<td style="padding:${strong ? '12px' : '6px'} 0 0;${strong ? 'font-weight:700;font-size:17px;' : `color:${C.muted};`}">${e(label)}</td>
<td align="right" style="padding:${strong ? '12px' : '6px'} 0 0;white-space:nowrap;${strong ? 'font-weight:700;font-size:17px;' : ''}">${e(value)}</td>
</tr>`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="font:15px/1.45 ${SANS};color:${C.ink};">
${rows}
${total('Sous-total', money(order.subtotal))}
${total('Livraison', order.shipping ? money(order.shipping) : 'Offerte')}
${total('Total', money(order.total), true)}
</table>`;
}

const addressBlock = (lines) => p(lines.map(e).join('<br>'), `color:${C.ink};`);

function itemsText(order, items, money) {
  const lines = items.map((it) => `- ${oneLine(it.name)} × ${it.quantity} : ${money(it.line_total)}`);
  lines.push('', `Sous-total : ${money(order.subtotal)}`, `Livraison : ${order.shipping ? money(order.shipping) : 'offerte'}`, `TOTAL : ${money(order.total)}`);
  return lines.join('\n');
}

const customerFooter = (config) =>
  `Une question sur votre commande ? Répondez simplement à cet e-mail.<br>${e(config.shopName)} · <a href="${e(config.baseUrl)}" style="color:${C.muted};">${e(config.baseUrl.replace(/^https?:\/\//, ''))}</a>`;

// ---------------------------------------------------------------- e-mails

function orderConfirmation({ config, order, items, payment }) {
  const { money, date, trackUrl, firstName, addressLines } = helpers(config, order);
  const paidWith = payment?.method_details ? `${payment.method_details}` : '';
  const subject = `Commande ${order.reference} confirmée`;
  const body = [
    badge('Paiement reçu'),
    '<div style="height:14px"></div>',
    h1(firstName ? `Merci pour votre commande, ${firstName} !` : 'Merci pour votre commande !'),
    p(`Nous avons bien reçu votre paiement de <strong>${e(money(order.total))}</strong>. Votre commande <strong>${e(order.reference)}</strong> est confirmée : nous la préparons et vous écrirons dès son expédition.`),
    button(trackUrl, 'Suivre ma commande'),
    h2('Récapitulatif'),
    itemsTable(order, items, money),
    h2('Paiement'),
    p(`${paidWith ? `${e(paidWith)}<br>` : ''}<span style="color:${C.muted};">Le ${e(date(order.paid_at))}</span>`),
    h2('Livraison à'),
    addressBlock(addressLines),
    p(`Téléphone : ${e(order.customer_phone)}`, `color:${C.muted};font-size:14px;margin:0;`),
  ].join('\n');
  const text = [
    firstName ? `Merci pour votre commande, ${oneLine(firstName)} !` : 'Merci pour votre commande !',
    '',
    `Nous avons bien reçu votre paiement de ${money(order.total)}. Votre commande ${order.reference} est confirmée : nous la préparons et vous écrirons dès son expédition.`,
    '',
    `Suivre ma commande : ${trackUrl}`,
    '',
    'RÉCAPITULATIF',
    itemsText(order, items, money),
    '',
    'PAIEMENT',
    [paidWith, `Le ${date(order.paid_at)}`].filter(Boolean).join(' — '),
    '',
    'LIVRAISON À',
    ...addressLines.map(oneLine),
    `Téléphone : ${oneLine(order.customer_phone)}`,
    '',
    'Une question ? Répondez simplement à cet e-mail.',
    config.shopName,
  ].join('\n');
  return {
    subject,
    html: layout(config, { preheader: `Paiement reçu — ${money(order.total)}. Merci pour votre confiance !`, title: subject, body, footer: customerFooter(config) }),
    text,
  };
}

function merchantNewOrder({ config, order, items, payment }) {
  const { money, date, addressLines } = helpers(config, order);
  const adminUrl = `${config.baseUrl}/admin/#commande=${encodeURIComponent(order.id)}`;
  const subject = `Nouvelle commande ${order.reference} · ${money(order.total)}`;
  const contact = [
    `${e(order.customer_name)}`,
    `<a href="mailto:${e(order.customer_email)}" style="color:${C.accent};">${e(order.customer_email)}</a>`,
    `<a href="tel:${e(order.customer_phone.replace(/[^\d+]/g, ''))}" style="color:${C.accent};">${e(order.customer_phone)}</a>`,
  ].join('<br>');
  const body = [
    badge('Payée'),
    '<div style="height:14px"></div>',
    h1(`Nouvelle commande ${order.reference}`),
    p(`<strong>${e(money(order.total))}</strong> encaissés le ${e(date(order.paid_at))}${payment?.method_details ? ` — ${e(payment.method_details)}` : ''}.`),
    button(adminUrl, 'Ouvrir dans l’administration'),
    h2('Articles à préparer'),
    itemsTable(order, items, money),
    h2('Client'),
    p(contact),
    h2('Adresse de livraison'),
    addressBlock(addressLines),
  ].join('\n');
  const text = [
    `Nouvelle commande ${order.reference} — ${money(order.total)}`,
    `Payée le ${date(order.paid_at)}${payment?.method_details ? ` (${payment.method_details})` : ''}`,
    '',
    'ARTICLES',
    itemsText(order, items, money),
    '',
    'CLIENT',
    oneLine(order.customer_name), oneLine(order.customer_email), oneLine(order.customer_phone),
    '',
    'LIVRAISON',
    ...addressLines.map(oneLine),
    '',
    `Administration : ${adminUrl}`,
  ].join('\n');
  return {
    subject,
    html: layout(config, {
      preheader: `${oneLine(order.customer_name)} — ${items.reduce((n, i) => n + i.quantity, 0)} article(s)`,
      title: subject, body,
      footer: `Notification envoyée par ${e(config.shopName)}. Répondre à cet e-mail écrit directement au client.`,
    }),
    text,
  };
}

function orderShipped({ config, order, items }) {
  const { money, trackUrl, firstName, addressLines } = helpers(config, order);
  const subject = `Votre commande ${order.reference} est en route`;
  const body = [
    badge('Expédiée'),
    '<div style="height:14px"></div>',
    h1(firstName ? `Bonne nouvelle, ${firstName} !` : 'Bonne nouvelle !'),
    p(`Votre commande <strong>${e(order.reference)}</strong> vient d’être expédiée. Elle sera livrée à l’adresse ci-dessous ; le livreur pourra vous joindre au ${e(order.customer_phone)}.`),
    button(trackUrl, 'Voir ma commande'),
    h2('Livraison à'),
    addressBlock(addressLines),
    h2('Contenu du colis'),
    itemsTable(order, items, money),
  ].join('\n');
  const text = [
    firstName ? `Bonne nouvelle, ${oneLine(firstName)} !` : 'Bonne nouvelle !',
    '',
    `Votre commande ${order.reference} vient d’être expédiée. Le livreur pourra vous joindre au ${oneLine(order.customer_phone)}.`,
    '',
    `Voir ma commande : ${trackUrl}`,
    '',
    'LIVRAISON À',
    ...addressLines.map(oneLine),
    '',
    'CONTENU DU COLIS',
    itemsText(order, items, money),
    '',
    config.shopName,
  ].join('\n');
  return {
    subject,
    html: layout(config, { preheader: `Votre commande ${order.reference} a quitté notre atelier.`, title: subject, body, footer: customerFooter(config) }),
    text,
  };
}

function orderRefunded({ config, order, items }) {
  const { money, trackUrl, firstName } = helpers(config, order);
  const subject = `Remboursement de votre commande ${order.reference}`;
  const body = [
    badge('Remboursée', 'accent'),
    '<div style="height:14px"></div>',
    h1(firstName ? `${firstName}, votre commande a été remboursée` : 'Votre commande a été remboursée'),
    p(`Nous avons remboursé <strong>${e(money(order.total))}</strong> pour la commande <strong>${e(order.reference)}</strong>, sur le moyen de paiement utilisé lors de l’achat.`),
    p(`Selon votre banque ou votre opérateur Mobile Money, le montant peut mettre quelques jours à apparaître.`, `color:${C.muted};`),
    button(trackUrl, 'Voir ma commande'),
    h2('Commande concernée'),
    itemsTable(order, items, money),
  ].join('\n');
  const text = [
    firstName ? `${oneLine(firstName)}, votre commande a été remboursée.` : 'Votre commande a été remboursée.',
    '',
    `Nous avons remboursé ${money(order.total)} pour la commande ${order.reference}, sur le moyen de paiement utilisé lors de l’achat.`,
    'Selon votre banque ou votre opérateur Mobile Money, le montant peut mettre quelques jours à apparaître.',
    '',
    `Voir ma commande : ${trackUrl}`,
    '',
    itemsText(order, items, money),
    '',
    config.shopName,
  ].join('\n');
  return {
    subject,
    html: layout(config, { preheader: `${money(order.total)} remboursés.`, title: subject, body, footer: customerFooter(config) }),
    text,
  };
}

function testEmail({ config, transportLabel }) {
  const subject = `E-mail de test — ${config.shopName}`;
  const body = [
    badge('Configuration OK'),
    '<div style="height:14px"></div>',
    h1('L’envoi d’e-mails fonctionne'),
    p(`Ce message de test a été envoyé par votre boutique via <strong>${e(transportLabel)}</strong>. Les confirmations de commande partiront de la même façon.`),
    p(`Pensez à vérifier qu’il n’est pas arrivé dans les indésirables (spam).`, `color:${C.muted};`),
  ].join('\n');
  return {
    subject,
    html: layout(config, { preheader: 'Votre boutique peut envoyer des e-mails.', title: subject, body, footer: e(config.shopName) }),
    text: `L’envoi d’e-mails fonctionne.\n\nCe message de test a été envoyé par votre boutique via ${transportLabel}.\n\n${config.shopName}`,
  };
}

const TEMPLATES = {
  order_confirmation: orderConfirmation,
  merchant_new_order: merchantNewOrder,
  order_shipped: orderShipped,
  order_refunded: orderRefunded,
};

const KIND_LABELS = {
  order_confirmation: 'Confirmation de commande (client)',
  merchant_new_order: 'Nouvelle commande (boutique)',
  order_shipped: 'Avis d’expédition (client)',
  order_refunded: 'Avis de remboursement (client)',
};

function render(kind, data) {
  const template = TEMPLATES[kind];
  if (!template) throw new Error(`Modèle d’e-mail inconnu : ${kind}`);
  const out = template(data);
  return { ...out, subject: oneLine(`${out.subject} — ${data.config.shopName}`).slice(0, 200) };
}

module.exports = { render, testEmail, KIND_LABELS };
