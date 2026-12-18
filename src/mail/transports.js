'use strict';
const fs = require('node:fs');
const path = require('node:path');

/**
 * Moyens d'envoi des e-mails. Chacun expose :
 *   name, label, send(message) → { messageId }   (message = { from, to, replyTo, subject, html, text })
 * Une erreur « permanente » (adresse refusée…) porte err.permanent = true : inutile de réessayer.
 */

class MailError extends Error {
  constructor(message, { permanent = false, cause } = {}) {
    super(message, { cause });
    this.name = 'MailError';
    this.permanent = permanent;
  }
}

/** SMTP (Gmail, Zoho, OVH, Brevo SMTP…) via nodemailer. */
function smtpTransport(mail) {
  const nodemailer = require('nodemailer');
  const { host, port, secure, user, pass, isGmail } = mail.smtp;
  const transporter = nodemailer.createTransport({
    host, port, secure,
    auth: { user, pass },
    requireTLS: !secure, // port 587 : STARTTLS obligatoire, jamais de mot de passe en clair
    connectionTimeout: 15_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
  });
  return {
    name: 'smtp',
    label: isGmail ? `Gmail (${user})` : `SMTP ${host}:${port}`,
    async send(message) {
      try {
        const info = await transporter.sendMail({
          from: { name: message.from.name, address: message.from.email },
          to: message.to,
          replyTo: message.replyTo || undefined,
          subject: message.subject,
          html: message.html,
          text: message.text,
        });
        if (info.rejected?.length) throw new MailError(`Adresse refusée par le serveur : ${info.rejected.join(', ')}`, { permanent: true });
        return { messageId: info.messageId || null };
      } catch (err) {
        if (err instanceof MailError) throw err;
        throw new MailError(describeSmtpError(err, isGmail), {
          // 55x = boîte inexistante / refus définitif ; 535 (authentification) reste « temporaire » : la config peut être corrigée.
          permanent: Number(err.responseCode) >= 550 && Number(err.responseCode) < 560,
          cause: err,
        });
      }
    },
    verify: () => transporter.verify(),
    close: () => transporter.close(),
  };
}

function describeSmtpError(err, isGmail) {
  if (err.code === 'EAUTH' || Number(err.responseCode) === 535) {
    return isGmail
      ? 'Gmail a refusé l’identification : utilisez un mot de passe d’application (16 lettres) créé sur myaccount.google.com/apppasswords, avec la validation en deux étapes activée.'
      : `Identification SMTP refusée (${err.response || err.message}).`;
  }
  if (['ETIMEDOUT', 'ESOCKET', 'ECONNECTION', 'ECONNREFUSED', 'ENOTFOUND'].includes(err.code)) {
    return `Serveur SMTP injoignable (${err.code}). Certains hébergeurs bloquent les ports SMTP sur leurs offres gratuites : utilisez alors Brevo (BREVO_API_KEY).`;
  }
  return `Erreur SMTP : ${err.response || err.message}`;
}

/** Brevo (ex-Sendinblue) par API HTTPS : fonctionne même quand les ports SMTP sont bloqués. */
function brevoTransport(mail, { fetchImpl }) {
  return {
    name: 'brevo',
    label: 'Brevo (API)',
    async send(message) {
      let res;
      try {
        res = await fetchImpl(`${mail.brevo.apiBase}/smtp/email`, {
          method: 'POST',
          headers: { 'api-key': mail.brevo.apiKey, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            sender: { name: message.from.name, email: message.from.email },
            to: [{ email: message.to }],
            ...(message.replyTo ? { replyTo: { email: message.replyTo } } : {}),
            subject: message.subject,
            htmlContent: message.html,
            textContent: message.text,
          }),
          signal: AbortSignal.timeout(15_000),
        });
      } catch (err) {
        throw new MailError(`Brevo injoignable : ${err.message}`, { cause: err });
      }
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        const detail = body?.message || res.statusText;
        if (res.status === 401) throw new MailError(`Clé API Brevo refusée : ${detail}`);
        // 400 : requête refusée (expéditeur non validé, adresse invalide…) — réessayer ne changerait rien.
        throw new MailError(`Brevo a refusé l’envoi (${res.status}) : ${detail}`, { permanent: res.status === 400 });
      }
      return { messageId: body?.messageId || null };
    },
  };
}

function outboxLabel(dir) {
  const rel = path.relative(process.cwd(), dir);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : dir;
}

/** Développement : écrit chaque e-mail dans data/emails/ au lieu de l'envoyer. */
function outboxTransport(mail, { log }) {
  let counter = 0;
  return {
    name: 'outbox',
    label: `dossier local ${outboxLabel(mail.outboxDir)}`,
    async send(message) {
      fs.mkdirSync(mail.outboxDir, { recursive: true });
      counter += 1;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const slug = message.to.replace(/[^a-z0-9]+/gi, '_').slice(0, 40);
      const file = path.join(mail.outboxDir, `${stamp}-${counter}-${slug}.html`);
      const header = `<!-- À : ${message.to} | Répondre à : ${message.replyTo || '—'} | Objet : ${message.subject} -->\n`;
      fs.writeFileSync(file, header + message.html);
      log.info(`E-mail « ${message.subject} » pour ${message.to} écrit dans ${outboxLabel(file)}`);
      return { messageId: `outbox:${path.basename(file)}` };
    },
  };
}

function disabledTransport(mail) {
  return {
    name: 'none',
    label: 'désactivé',
    disabled: true,
    reason: mail.disabledReason || 'envoi d’e-mails non configuré',
    async send() { throw new MailError(`Envoi d’e-mails non configuré (${mail.disabledReason || 'aucun service'}).`); },
  };
}

function createTransport(mail, { fetchImpl = globalThis.fetch, log }) {
  switch (mail.transport) {
    case 'smtp': return smtpTransport(mail);
    case 'brevo': return brevoTransport(mail, { fetchImpl });
    case 'outbox': return outboxTransport(mail, { log });
    default: return disabledTransport(mail);
  }
}

module.exports = { createTransport, MailError };
