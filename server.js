require('dotenv').config();

const path = require('path');
const express = require('express');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const { isValidEmail, hasSmtpConfig, sendEmail } = require('./src/mailer');

const MAX_FILES = 10;

function getMaxTotalMb() {
  const parsed = Number(process.env.MAX_TOTAL_MB);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 20;
}

function createApp(options = {}) {
  const app = express();
  const maxTotalMb = options.maxTotalMb ?? getMaxTotalMb();
  const maxTotalBytes = Math.floor(maxTotalMb * 1024 * 1024);
  const emailSender = options.sendEmail || sendEmail;

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      files: MAX_FILES,
      fileSize: maxTotalBytes,
      fieldSize: 512 * 1024,
    },
  });

  const sendLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: options.rateLimitMax ?? 25,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: 'Too many requests from this IP. Please wait a few minutes and try again.',
    },
  });

  app.use(express.static(path.join(__dirname, 'public')));

  app.get('/api/config', (_req, res) => {
    res.json({
      ok: true,
      mode: hasSmtpConfig() ? 'smtp' : 'preview',
      maxTotalMb,
      maxFiles: MAX_FILES,
    });
  });

  app.post('/api/send', sendLimiter, (req, res) => {
    upload.array('files', MAX_FILES)(req, res, async (uploadErr) => {
      if (uploadErr) {
        if (uploadErr instanceof multer.MulterError) {
          if (uploadErr.code === 'LIMIT_FILE_SIZE') {
            return res.status(413).json({
              error: `Files exceed the ${maxTotalMb} MB attachment limit.`,
            });
          }
          if (uploadErr.code === 'LIMIT_FILE_COUNT' || uploadErr.code === 'LIMIT_UNEXPECTED_FILE') {
            return res.status(400).json({
              error: `You can attach up to ${MAX_FILES} files per email.`,
            });
          }
        }
        return res.status(400).json({
          error: uploadErr.message || 'Could not process uploaded files.',
        });
      }

      const to = typeof req.body?.to === 'string' ? req.body.to.trim() : '';
      const subject = typeof req.body?.subject === 'string' ? req.body.subject.trim() : '';
      const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
      const files = Array.isArray(req.files) ? req.files : [];

      if (!isValidEmail(to)) {
        return res.status(400).json({
          error: 'Please enter a valid recipient email address.',
        });
      }

      if (files.length === 0) {
        return res.status(400).json({
          error: 'Please attach at least one file to send.',
        });
      }

      const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
      if (totalBytes > maxTotalBytes) {
        return res.status(413).json({
          error: `Total attachment size exceeds ${maxTotalMb} MB.`,
        });
      }

      try {
        const result = await emailSender({ to, subject, message, files });
        return res.json({
          ok: true,
          to,
          fileCount: files.length,
          totalBytes,
          mode: result.mode,
          messageId: result.messageId,
          previewUrl: result.previewUrl,
        });
      } catch (err) {
        console.error('Failed to send email:', err);
        return res.status(502).json({
          error: 'Could not deliver the email. Check your SMTP settings and try again.',
        });
      }
    });
  });

  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  const app = createApp();
  app.listen(port, () => {
    const mode = hasSmtpConfig() ? 'SMTP configured' : 'Test preview mode (Ethereal)';
    console.log(`OxySend running at http://localhost:${port} [${mode}]`);
  });
}

module.exports = { createApp, getMaxTotalMb, MAX_FILES };
