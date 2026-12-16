const path = require('node:path');
const nodemailer = require('nodemailer');

let cachedTestTransporter = null;

// Extensions commonly rejected as direct email attachments by Brevo and mail providers.
const BLOCKED_ATTACHMENT_EXTS = new Set([
  '.bat', '.cmd', '.com', '.cpl', '.dll', '.exe', '.hta', '.jar',
  '.js', '.jse', '.msi', '.msp', '.pif', '.ps1', '.reg', '.scr',
  '.sh', '.vb', '.vbe', '.vbs', '.wsf', '.wsh',
]);

const LOCAL_PART_RE = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const DOMAIN_LABEL_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;

/**
 * Validates an email address across domains and multi-level subdomains
 * while guarding against header injection.
 */
function isValidEmail(email) {
  if (typeof email !== 'string') return false;
  const trimmed = email.trim();
  if (!trimmed || trimmed.length > 254 || /[\r\n\s]/.test(trimmed)) {
    return false;
  }

  const atIndex = trimmed.indexOf('@');
  if (atIndex <= 0 || atIndex !== trimmed.lastIndexOf('@')) {
    return false;
  }

  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);

  if (local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) {
    return false;
  }
  if (!LOCAL_PART_RE.test(local)) {
    return false;
  }

  if (domain.length > 253) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;

  for (const label of labels) {
    if (!DOMAIN_LABEL_RE.test(label)) {
      return false;
    }
  }

  const tld = labels[labels.length - 1];
  if (tld.length < 2 || /^\d+$/.test(tld)) {
    return false;
  }

  return true;
}

/**
 * Parses comma, semicolon, or whitespace-separated email recipients,
 * deduplicating case-insensitively and returning valid and invalid lists.
 */
function parseRecipients(input) {
  let rawTokens = [];

  if (Array.isArray(input)) {
    rawTokens = input.flatMap((item) => String(item || '').split(/[\s,;]+/));
  } else if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          rawTokens = parsed.flatMap((item) => String(item || '').split(/[\s,;]+/));
        } else {
          rawTokens = trimmed.split(/[\s,;]+/);
        }
      } catch {
        rawTokens = trimmed.split(/[\s,;]+/);
      }
    } else {
      rawTokens = trimmed.split(/[\s,;]+/);
    }
  }

  const valid = [];
  const invalid = [];
  const seen = new Set();

  for (const raw of rawTokens) {
    const candidate = raw.trim();
    if (!candidate) continue;
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    if (isValidEmail(candidate)) {
      valid.push(candidate);
    } else {
      invalid.push(candidate);
    }
  }

  return { valid, invalid };
}

function hasBlockedAttachmentExt(files) {
  if (!Array.isArray(files)) return false;
  return files.some((file) => {
    const ext = path.extname(String(file?.originalname || '')).toLowerCase();
    return ext && BLOCKED_ATTACHMENT_EXTS.has(ext);
  });
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function hasSmtpConfig() {
  return Boolean(
    process.env.SMTP_HOST &&
    process.env.SMTP_USER &&
    process.env.SMTP_PASS
  );
}

async function resolveTransporter() {
  if (hasSmtpConfig()) {
    const port = Number(process.env.SMTP_PORT || 587);
    const secure = process.env.SMTP_SECURE === 'true' || port === 465;

    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });

    return { transporter, mode: 'smtp' };
  }

  if (!cachedTestTransporter) {
    const testAccount = await nodemailer.createTestAccount();
    cachedTestTransporter = nodemailer.createTransport({
      host: testAccount.smtp.host,
      port: testAccount.smtp.port,
      secure: testAccount.smtp.secure,
      auth: {
        user: testAccount.user,
        pass: testAccount.pass,
      },
    });
  }

  return { transporter: cachedTestTransporter, mode: 'preview' };
}

async function verifySmtpConnection() {
  if (!hasSmtpConfig()) {
    return { configured: false, ok: true, mode: 'preview' };
  }
  const { transporter } = await resolveTransporter();
  await transporter.verify();
  return { configured: true, ok: true, mode: 'smtp' };
}

function buildEmailContent({ subject, message, files, downloadUrl = null, expiresAt = null }) {
  const cleanSubject = (subject || '').trim() || 'Files sent via OxySend';
  const cleanMessage = (message || '').trim();

  const fileLines = files.map((file) => `- ${file.originalname} (${formatBytes(file.size)})`);
  const expiryText = expiresAt ? new Date(expiresAt).toUTCString() : null;

  const textParts = [];
  if (cleanMessage) {
    textParts.push(cleanMessage);
  }
  if (downloadUrl) {
    textParts.push(
      `Download your files (${files.length}): ${downloadUrl}` +
      (expiryText ? `\nLink expires: ${expiryText}` : '')
    );
  }
  textParts.push(`Files (${files.length}):\n${fileLines.join('\n')}`);
  textParts.push('Sent with OxySend.');

  const safeMessageHtml = cleanMessage
    ? `<p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#18181b;white-space:pre-wrap;">${escapeHtml(cleanMessage)}</p>`
    : '';

  const downloadBlockHtml = downloadUrl
    ? `<div style="margin:0 0 22px;padding:16px;border-radius:10px;background:#f4f7ff;border:1px solid #dbeafe;">
         <div style="font-size:13px;color:#1e3a8a;margin-bottom:10px;">
           Your files are ready to download${expiryText ? ` (expires ${escapeHtml(expiryText)})` : ''}.
         </div>
         <a href="${escapeHtml(downloadUrl)}" style="display:inline-block;padding:10px 18px;border-radius:8px;background:#1d4ed8;color:#ffffff;font-size:14px;font-weight:600;text-decoration:none;">
           Download files
         </a>
       </div>`
    : '';

  const fileListHtml = files
    .map(
      (file) =>
        `<li style="padding:8px 0;border-bottom:1px solid #eceae4;font-size:14px;color:#27272a;">` +
        `<strong style="font-weight:600;">${escapeHtml(file.originalname)}</strong> ` +
        `<span style="color:#71717a;">(${formatBytes(file.size)})</span>` +
        `</li>`
    )
    .join('');

  const html = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f7f6f2;padding:32px 16px;">
      <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e4e2dc;border-radius:12px;padding:28px;">
        <div style="font-size:13px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:#0f62fe;margin-bottom:14px;">
          OxySend
        </div>
        ${safeMessageHtml}
        ${downloadBlockHtml}
        <div style="font-size:13px;font-weight:600;color:#52525b;margin-bottom:8px;">
          ${downloadUrl ? 'Included files' : 'Attachments'} (${files.length})
        </div>
        <ul style="list-style:none;padding:0;margin:0;">
          ${fileListHtml}
        </ul>
      </div>
    </div>
  `.trim();

  return {
    subject: cleanSubject.replace(/[\r\n]+/g, ' ').slice(0, 200),
    text: textParts.join('\n\n'),
    html,
  };
}

function formatMailerError(err) {
  const code = err?.code || '';
  const responseCode = err?.responseCode;
  if (code === 'EAUTH' || responseCode === 535) {
    return 'SMTP authentication failed. Check SMTP_USER and SMTP_PASS.';
  }
  if (code === 'ECONNECTION' || code === 'ETIMEDOUT' || code === 'ENOTFOUND') {
    return 'Could not connect to the SMTP server. Check SMTP_HOST and SMTP_PORT.';
  }
  if (responseCode === 552) {
    return 'The mail provider rejected the attachment size.';
  }
  if (responseCode === 550 || responseCode === 553 || responseCode === 554) {
    return 'The mail provider rejected the sender or recipient address.';
  }
  return 'Could not deliver the email. Check your SMTP settings and try again.';
}

async function sendEmail(
  { to, subject, message, files, downloadUrl = null, expiresAt = null },
  options = {}
) {
  const recipients = Array.isArray(to) ? to : parseRecipients(to).valid;
  if (recipients.length === 0) {
    throw new Error('No valid recipients provided.');
  }

  const { transporter, mode } = options.transporter
    ? { transporter: options.transporter, mode: options.mode || 'custom' }
    : await resolveTransporter();

  const content = buildEmailContent({ subject, message, files, downloadUrl, expiresAt });
  const fromAddress = process.env.MAIL_FROM || '"OxySend" <noreply@oxysend.local>';

  const mailOptions = {
    from: fromAddress,
    to: recipients,
    subject: content.subject,
    text: content.text,
    html: content.html,
  };

  if (!downloadUrl) {
    mailOptions.attachments = files.map((file) => ({
      filename: file.originalname,
      ...(file.path ? { path: file.path } : { content: file.buffer }),
      contentType: file.mimetype,
    }));
  }

  const info = await transporter.sendMail(mailOptions);
  const previewUrl = mode === 'preview' ? nodemailer.getTestMessageUrl(info) || null : null;

  return {
    messageId: info.messageId,
    mode,
    previewUrl,
  };
}

module.exports = {
  isValidEmail,
  parseRecipients,
  hasBlockedAttachmentExt,
  escapeHtml,
  formatBytes,
  hasSmtpConfig,
  verifySmtpConnection,
  buildEmailContent,
  formatMailerError,
  sendEmail,
};
