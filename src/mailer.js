const fsp = require('node:fs/promises');
const path = require('node:path');
const nodemailer = require('nodemailer');

let cachedTestTransporter = null;

// Extensions commonly rejected as direct email attachments by Brevo and mail providers.
const BLOCKED_ATTACHMENT_EXTS = new Set([
  '.bat', '.cmd', '.com', '.cpl', '.dll', '.exe', '.hta', '.jar',
  '.js', '.jse', '.msi', '.msp', '.pif', '.ps1', '.reg', '.scr',
  '.sh', '.vb', '.vbe', '.vbs', '.wsf', '.wsh',
]);

const SMTP_NETWORK_ERROR_CODES = new Set([
  'ECONNECTION',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'ESOCKET',
  'ETIMEDOUT',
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

/**
 * Parses MAIL_FROM values like '"OxySend" <user@example.com>' or 'user@example.com'.
 */
function parseFromAddress(rawFrom) {
  const value = String(rawFrom || '').trim() || '"OxySend" <noreply@oxysend.local>';
  const angleMatch = value.match(/^(.*)<([^<>]+)>$/);
  if (angleMatch) {
    const rawName = angleMatch[1].trim().replace(/^["']|["']$/g, '').trim();
    const email = angleMatch[2].trim();
    return rawName ? { name: rawName, email } : { email };
  }
  return { email: value };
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

function hasBrevoApiConfig() {
  return Boolean(process.env.BREVO_API_KEY && process.env.BREVO_API_KEY.trim());
}

function getGmailCredentials(options = {}) {
  const user = String(options.gmailUser ?? process.env.GMAIL_USER ?? '').trim();
  const pass = String(options.gmailAppPass ?? process.env.GMAIL_APP_PASS ?? '').replace(/\s+/g, '');
  return { user, pass };
}

function hasGmailConfig(options = {}) {
  if (options.gmailTransporter) return true;
  const { user, pass } = getGmailCredentials(options);
  return Boolean(user && pass);
}

function getDeliveryMode() {
  if (process.env.MAIL_TRANSPORT === 'brevo-api' && hasBrevoApiConfig()) {
    return 'brevo-api';
  }
  if (hasSmtpConfig()) return 'smtp';
  if (hasBrevoApiConfig()) return 'brevo-api';
  if (hasGmailConfig()) return 'gmail';
  return 'preview';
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
    return {
      configured: hasBrevoApiConfig() || hasGmailConfig(),
      ok: true,
      mode: getDeliveryMode(),
    };
  }
  const { transporter } = await resolveTransporter();
  await transporter.verify();
  return { configured: true, ok: true, mode: 'smtp' };
}

function buildDefaultSubject(files) {
  if (!Array.isArray(files) || files.length === 0) return 'Shared files';
  const first = files[0].originalname || 'file';
  if (files.length === 1) return first;
  return `${first} + ${files.length - 1} more`;
}

function buildEmailContent({ subject, message, files, downloadUrl = null, expiresAt = null }) {
  const cleanSubject = (subject || '').trim() || buildDefaultSubject(files);
  const cleanMessage = (message || '').trim();

  const fileLines = files.map((file) => `- ${file.originalname} (${formatBytes(file.size)})`);
  const expiryText = expiresAt ? new Date(expiresAt).toUTCString() : null;

  const textParts = [];
  if (cleanMessage) {
    textParts.push(cleanMessage);
  }
  if (downloadUrl) {
    textParts.push(
      `Download link: ${downloadUrl}` +
      (expiryText ? `\nExpires: ${expiryText}` : '')
    );
  }
  textParts.push(`Files (${files.length}):\n${fileLines.join('\n')}`);

  const safeMessageHtml = cleanMessage
    ? `<p style="margin:0 0 14px;white-space:pre-wrap;word-break:break-word;">${escapeHtml(cleanMessage)}</p>`
    : '';

  const downloadHtml = downloadUrl
    ? `<p style="margin:0 0 14px;">` +
      `Download link: <a href="${escapeHtml(downloadUrl)}">${escapeHtml(downloadUrl)}</a>` +
      (expiryText ? `<br><span style="color:#666666;font-size:12px;">Expires ${escapeHtml(expiryText)}</span>` : '') +
      `</p>`
    : '';

  const fileListHtml = files
    .map(
      (file) =>
        `<li style="margin:0 0 4px;">${escapeHtml(file.originalname)} <span style="color:#666666;">(${formatBytes(file.size)})</span></li>`
    )
    .join('');

  const html = `
    <div style="font-size:14px;line-height:1.55;">
      ${safeMessageHtml}
      ${downloadHtml}
      <div style="margin:0 0 6px;font-weight:700;">Files (${files.length}):</div>
      <ul style="margin:0;padding-left:18px;">
        ${fileListHtml}
      </ul>
    </div>
  `.trim();

  return {
    subject: cleanSubject.replace(/[\r\n]+/g, ' ').slice(0, 200),
    text: textParts.join('\n\n'),
    html,
  };
}

async function buildNodemailerAttachments(files, downloadUrl) {
  if (downloadUrl || !Array.isArray(files) || files.length === 0) {
    return undefined;
  }

  return Promise.all(
    files.map(async (file) => {
      if (file.path) {
        return {
          filename: file.originalname,
          path: file.path,
          contentType: file.mimetype,
        };
      }
      const content =
        typeof file.getStream === 'function'
          ? await file.getStream()
          : file.buffer;
      return {
        filename: file.originalname,
        content,
        contentType: file.mimetype,
      };
    })
  );
}

async function sendViaBrevoApi(
  { recipients, content, files, downloadUrl, fromAddress },
  options = {}
) {
  const apiKey = (options.brevoApiKey || process.env.BREVO_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error('BREVO_API_KEY is not configured.');
  }

  const endpoint = options.brevoEndpoint || 'https://api.brevo.com/v3/smtp/email';
  const fetchImpl = options.fetchImpl || fetch;
  const sender = parseFromAddress(fromAddress);

  const payload = {
    sender,
    to: recipients.map((email) => ({ email })),
    subject: content.subject,
    htmlContent: content.html,
    textContent: content.text,
  };

  if (!downloadUrl && Array.isArray(files) && files.length > 0) {
    const attachments = [];
    for (const file of files) {
      let buffer;
      if (file.buffer) {
        buffer = file.buffer;
      } else if (typeof file.getBuffer === 'function') {
        buffer = await file.getBuffer();
      } else {
        buffer = await fsp.readFile(file.path);
      }
      attachments.push({
        name: file.originalname,
        content: buffer.toString('base64'),
      });
    }
    payload.attachment = attachments;
  }

  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'api-key': apiKey,
    },
    body: JSON.stringify(payload),
    signal: options.signal || AbortSignal.timeout(20000),
  });

  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(body.message || `Brevo API error (${response.status})`);
    err.code = 'BREVO_API_ERROR';
    err.statusCode = response.status;
    throw err;
  }

  return {
    messageId: body.messageId || null,
    mode: 'brevo-api',
    previewUrl: null,
  };
}

async function sendViaGmail(
  { recipients, content, files, downloadUrl, fromAddress },
  options = {}
) {
  const { user, pass } = getGmailCredentials(options);
  const transporter =
    options.gmailTransporter ||
    nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: { user, pass },
    });

  const parsedFrom = parseFromAddress(fromAddress);
  const gmailFrom = user
    ? (parsedFrom.name ? `"${parsedFrom.name}" <${user}>` : user)
    : fromAddress;

  const attachments = await buildNodemailerAttachments(files, downloadUrl);
  const info = await transporter.sendMail({
    from: gmailFrom,
    to: recipients,
    subject: content.subject,
    text: content.text,
    html: content.html,
    ...(attachments ? { attachments } : {}),
  });

  return {
    messageId: info.messageId,
    mode: 'gmail',
    previewUrl: null,
  };
}

function shouldFallbackFromBrevoApi(err) {
  if (!err) return false;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  if (err.code === 'BREVO_API_ERROR') {
    // 401/403 covers 90-day expired/revoked API key; 429 is quota; 5xx is Brevo outage.
    return err.statusCode === 401 || err.statusCode === 403 || err.statusCode === 429 || err.statusCode >= 500;
  }
  return true;
}

function formatMailerError(err) {
  if (err?.code === 'BREVO_API_ERROR') {
    if (err.statusCode === 401 || err.statusCode === 403) {
      return 'Brevo API authentication failed. Check BREVO_API_KEY.';
    }
    if (err.statusCode === 413) {
      return 'Brevo rejected the email attachment size.';
    }
    if (err.statusCode === 429) {
      return 'Brevo API rate limit reached. Please wait a moment and try again.';
    }
    if (err.statusCode === 400) {
      return 'Brevo rejected the sender or recipient email configuration.';
    }
    return 'Brevo API could not deliver the email. Please try again.';
  }

  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    return 'Timed out connecting to the mail provider. Please try again.';
  }

  const code = err?.code || '';
  const responseCode = err?.responseCode;
  if (code === 'EAUTH' || responseCode === 535) {
    return 'SMTP authentication failed. Check your mail username and password.';
  }
  if (SMTP_NETWORK_ERROR_CODES.has(code)) {
    return 'Could not connect to the SMTP server. Check SMTP_HOST and SMTP_PORT.';
  }
  if (responseCode === 552) {
    return 'The mail provider rejected the attachment size.';
  }
  if (responseCode === 550 || responseCode === 553 || responseCode === 554) {
    return 'The mail provider rejected the sender or recipient address.';
  }
  return 'Could not deliver the email. Check your mail provider settings and try again.';
}

async function sendEmail(
  { to, subject, message, files, downloadUrl = null, expiresAt = null },
  options = {}
) {
  const recipients = Array.isArray(to) ? to : parseRecipients(to).valid;
  if (recipients.length === 0) {
    throw new Error('No valid recipients provided.');
  }

  const content = buildEmailContent({ subject, message, files, downloadUrl, expiresAt });
  const fromAddress = process.env.MAIL_FROM || '"OxySend" <noreply@oxysend.local>';
  const gmailAvailable = hasGmailConfig(options);

  const preferBrevoApi =
    !options.transporter &&
    (options.preferBrevoApi ||
      (process.env.MAIL_TRANSPORT === 'brevo-api' && hasBrevoApiConfig()) ||
      (!hasSmtpConfig() && (hasBrevoApiConfig() || Boolean(options.brevoApiKey))));

  if (preferBrevoApi) {
    try {
      return await sendViaBrevoApi(
        { recipients, content, files, downloadUrl, fromAddress },
        options
      );
    } catch (err) {
      if (gmailAvailable && shouldFallbackFromBrevoApi(err)) {
        return sendViaGmail(
          { recipients, content, files, downloadUrl, fromAddress },
          options
        );
      }
      throw err;
    }
  }

  if (!options.transporter && !hasSmtpConfig() && gmailAvailable) {
    return sendViaGmail(
      { recipients, content, files, downloadUrl, fromAddress },
      options
    );
  }

  const { transporter, mode } = options.transporter
    ? { transporter: options.transporter, mode: options.mode || 'custom' }
    : await resolveTransporter();

  const attachments = await buildNodemailerAttachments(files, downloadUrl);
  const mailOptions = {
    from: fromAddress,
    to: recipients,
    subject: content.subject,
    text: content.text,
    html: content.html,
    ...(attachments ? { attachments } : {}),
  };

  try {
    const info = await transporter.sendMail(mailOptions);
    const previewUrl = mode === 'preview' ? nodemailer.getTestMessageUrl(info) || null : null;

    return {
      messageId: info.messageId,
      mode,
      previewUrl,
    };
  } catch (err) {
    const brevoApiAvailable = hasBrevoApiConfig() || Boolean(options.brevoApiKey);

    if (SMTP_NETWORK_ERROR_CODES.has(err?.code) && brevoApiAvailable) {
      try {
        return await sendViaBrevoApi(
          { recipients, content, files, downloadUrl, fromAddress },
          options
        );
      } catch (apiErr) {
        if (gmailAvailable && shouldFallbackFromBrevoApi(apiErr)) {
          return sendViaGmail(
            { recipients, content, files, downloadUrl, fromAddress },
            options
          );
        }
        throw apiErr;
      }
    }

    if (SMTP_NETWORK_ERROR_CODES.has(err?.code) && gmailAvailable) {
      return sendViaGmail(
        { recipients, content, files, downloadUrl, fromAddress },
        options
      );
    }

    throw err;
  }
}

module.exports = {
  isValidEmail,
  parseRecipients,
  parseFromAddress,
  hasBlockedAttachmentExt,
  escapeHtml,
  formatBytes,
  hasSmtpConfig,
  hasBrevoApiConfig,
  hasGmailConfig,
  getGmailCredentials,
  getDeliveryMode,
  verifySmtpConnection,
  buildEmailContent,
  formatMailerError,
  sendEmail,
};
