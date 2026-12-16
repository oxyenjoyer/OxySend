const nodemailer = require('nodemailer');

let cachedTestTransporter = null;

/**
 * Validates an email address and guards against header injection.
 */
function isValidEmail(email) {
  if (typeof email !== 'string') return false;
  const trimmed = email.trim();
  if (!trimmed || trimmed.length > 254 || /[\r\n]/.test(trimmed)) {
    return false;
  }
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed);
}

/**
 * Escapes HTML special characters to prevent markup injection in email bodies.
 */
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

/**
 * Returns an active Nodemailer transporter and delivery mode ('smtp' or 'preview').
 */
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

function buildEmailContent({ subject, message, files }) {
  const cleanSubject = (subject || '').trim() || 'Files sent via OxySend';
  const cleanMessage = (message || '').trim();

  const fileLines = files.map((file) => `- ${file.originalname} (${formatBytes(file.size)})`);
  const textParts = [];
  if (cleanMessage) {
    textParts.push(cleanMessage);
  }
  textParts.push(`Attached files (${files.length}):\n${fileLines.join('\n')}`);
  textParts.push('Sent with OxySend.');

  const safeMessageHtml = cleanMessage
    ? `<p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#18181b;white-space:pre-wrap;">${escapeHtml(cleanMessage)}</p>`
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
        <div style="font-size:13px;font-weight:600;color:#52525b;margin-bottom:8px;">
          Attachments (${files.length})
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

/**
 * Sends an email with uploaded files attached.
 */
async function sendEmail({ to, subject, message, files }, options = {}) {
  const { transporter, mode } = options.transporter
    ? { transporter: options.transporter, mode: options.mode || 'custom' }
    : await resolveTransporter();

  const content = buildEmailContent({ subject, message, files });
  const fromAddress = process.env.MAIL_FROM || '"OxySend" <noreply@oxysend.local>';

  const info = await transporter.sendMail({
    from: fromAddress,
    to: to.trim(),
    subject: content.subject,
    text: content.text,
    html: content.html,
    attachments: files.map((file) => ({
      filename: file.originalname,
      content: file.buffer,
      contentType: file.mimetype,
    })),
  });

  const previewUrl = mode === 'preview' ? nodemailer.getTestMessageUrl(info) || null : null;

  return {
    messageId: info.messageId,
    mode,
    previewUrl,
  };
}

module.exports = {
  isValidEmail,
  escapeHtml,
  formatBytes,
  hasSmtpConfig,
  buildEmailContent,
  sendEmail,
};
