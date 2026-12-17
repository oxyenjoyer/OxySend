require('dotenv').config();

const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');
const multer = require('multer');
const { ZipArchive } = require('archiver');
const rateLimit = require('express-rate-limit');
const {
  parseRecipients,
  hasBlockedAttachmentExt,
  hasSmtpConfig,
  getDeliveryMode,
  verifySmtpConnection,
  formatMailerError,
  sendEmail,
} = require('./src/mailer');
const { createStorage } = require('./src/storage');
const { createDailyQuota } = require('./src/quota');

const MAX_FILES = 20;
const MAX_RECIPIENTS = 10;

function readPositiveNumber(envName, fallback) {
  const parsed = Number(process.env[envName]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function readNonNegativeNumber(envName, fallback) {
  if (process.env[envName] === undefined || process.env[envName] === '') return fallback;
  const parsed = Number(process.env[envName]);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function getBaseUrl(req, explicitBaseUrl) {
  const configured = explicitBaseUrl !== undefined ? explicitBaseUrl : process.env.BASE_URL;
  if (configured && /^https?:\/\//i.test(String(configured).trim())) {
    return String(configured).trim().replace(/\/+$/, '');
  }
  const host = req.get('host');
  return `${req.protocol}://${host}`;
}

function createApp(options = {}) {
  const app = express();
  app.disable('x-powered-by');
  if (process.env.TRUST_PROXY === 'true' || options.trustProxy) {
    app.set('trust proxy', 1);
  }

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });

  const maxTotalMb = options.maxTotalMb ?? readPositiveNumber('MAX_TOTAL_MB', 500);
  const directAttachMb = options.directAttachMb ?? readPositiveNumber('DIRECT_ATTACH_MB', 15);
  const linkTtlHours = options.linkTtlHours ?? readPositiveNumber('LINK_TTL_HOURS', 24);
  const maxFiles = options.maxFiles ?? MAX_FILES;
  const maxRecipients = options.maxRecipients ?? MAX_RECIPIENTS;
  const dailyEmailLimit = options.dailyEmailLimit ?? readNonNegativeNumber('DAILY_EMAIL_LIMIT', 250);
  const maxStorageMb = options.maxStorageMb ?? readNonNegativeNumber('MAX_STORAGE_MB', 4096);

  const maxTotalBytes = Math.floor(maxTotalMb * 1024 * 1024);
  const directAttachBytes = Math.floor(directAttachMb * 1024 * 1024);
  const maxStorageBytes = maxStorageMb > 0 ? Math.floor(maxStorageMb * 1024 * 1024) : 0;

  const storageDir = options.storageDir || path.join(__dirname, 'storage');
  const storage =
    options.storage ||
    createStorage(storageDir, {
      driver: options.storageDriver,
      r2: options.r2,
    });
  const quota = createDailyQuota(storageDir, dailyEmailLimit);
  const emailSender = options.sendEmail || sendEmail;

  const upload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => cb(null, storage.tmpDir),
      filename: (req, file, cb) => {
        const prefix = crypto.randomBytes(8).toString('hex');
        const ext = path.extname(file.originalname || '').replace(/[^a-zA-Z0-9.]/g, '').slice(0, 16);
        const filename = `${prefix}${ext}`;
        if (!Array.isArray(req._pendingTempPaths)) {
          req._pendingTempPaths = [];
        }
        req._pendingTempPaths.push(path.join(storage.tmpDir, filename));
        cb(null, filename);
      },
    }),
    limits: {
      files: maxFiles,
      fileSize: maxTotalBytes,
      fieldSize: 512 * 1024,
    },
  });

  function cleanupPendingTempPaths(req) {
    const paths = Array.isArray(req._pendingTempPaths) ? req._pendingTempPaths : [];
    req._pendingTempPaths = [];
    return storage.removeTempFiles(paths.map((filePath) => ({ path: filePath })));
  }

  async function hasStorageCapacity(incomingBytes = 0) {
    if (!(maxStorageBytes > 0)) return true;
    const usedBytes = await storage.getStorageUsageBytes();
    return usedBytes + incomingBytes <= maxStorageBytes;
  }

  const sendLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: options.rateLimitMax ?? 25,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: 'Too many requests from this IP. Please wait a few minutes and try again.',
    },
  });

  const uploadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: options.uploadRateLimitMax ?? 150,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: 'Too many file uploads from this IP. Please wait a few minutes and try again.',
    },
  });

  app.use(express.json({ limit: '512kb' }));
  app.use((err, _req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      return res.status(400).json({ error: 'Invalid JSON request body.' });
    }
    return next(err);
  });
  app.use(express.static(path.join(__dirname, 'public')));

  app.get('/api/config', (_req, res) => {
    res.json({
      ok: true,
      mode: getDeliveryMode(),
      storageDriver: storage.driver,
      maxTotalMb,
      directAttachMb,
      linkTtlHours,
      maxFiles,
      maxRecipients,
    });
  });

  // Lightweight keep-alive endpoint (supports GET/HEAD) with zero storage API calls.
  app.get('/api/ping', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, ts: Date.now() });
  });

  app.get('/api/health', async (_req, res) => {
    try {
      const [usedBytes, quotaStatus] = await Promise.all([
        storage.getStorageUsageBytes({ allowStale: true }),
        quota.getStatus(),
      ]);
      res.json({
        ok: true,
        mode: getDeliveryMode(),
        storageDriver: storage.driver,
        storageUsedMb: Number((usedBytes / (1024 * 1024)).toFixed(2)),
        maxStorageMb,
        dailyEmailLimit: quotaStatus.limit,
        dailyEmailRemaining: quotaStatus.remaining,
      });
    } catch (err) {
      console.error('Health check error:', err);
      res.status(500).json({ ok: false });
    }
  });

  // Pre-upload a single file immediately when selected/dropped in the UI.
  app.post('/api/uploads', uploadLimiter, async (req, res) => {
    const contentLength = Number(req.headers['content-length'] || 0);
    const hasCapacityBefore = await hasStorageCapacity(
      Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0
    );
    if (!hasCapacityBefore) {
      return res.status(507).json({
        error: 'Server storage is currently full. Please try again later.',
      });
    }

    let aborted = false;
    req.on('aborted', () => {
      aborted = true;
      cleanupPendingTempPaths(req).catch(() => {});
    });

    upload.single('file')(req, res, async (uploadErr) => {
      if (aborted) {
        await cleanupPendingTempPaths(req);
        return;
      }

      if (uploadErr) {
        await cleanupPendingTempPaths(req);
        if (req.file) await storage.removeTempFiles([req.file]);
        if (uploadErr instanceof multer.MulterError && uploadErr.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({
            error: `File exceeds the ${maxTotalMb} MB upload limit.`,
          });
        }
        return res.status(400).json({
          error: uploadErr.message || 'Could not process uploaded file.',
        });
      }

      if (!req.file) {
        return res.status(400).json({ error: 'No file provided.' });
      }

      // Note: req.file is already written inside tmpDir, so check current total usage without double-counting it.
      if (!(await hasStorageCapacity(0))) {
        await storage.removeTempFiles([req.file]);
        return res.status(507).json({
          error: 'Server storage is currently full. Please try again later.',
        });
      }

      try {
        const staged = await storage.saveStagedFile(req.file);
        return res.json({
          ok: true,
          id: staged.id,
          name: staged.originalname,
          size: staged.size,
        });
      } catch (err) {
        await storage.removeTempFiles([req.file]);
        console.error('Failed to stage file:', err);
        return res.status(500).json({ error: 'Could not save uploaded file.' });
      }
    });
  });

  app.delete('/api/uploads/:id', async (req, res) => {
    try {
      await storage.deleteStagedFile(req.params.id);
      return res.json({ ok: true });
    } catch (err) {
      console.error('Failed to delete staged file:', err);
      return res.status(500).json({ error: 'Could not remove uploaded file.' });
    }
  });

  async function handleSendRequest(req, res, multipartFiles = []) {
    const isMultipart = multipartFiles.length > 0;

    try {
      const { valid: recipients, invalid: invalidEmails } = parseRecipients(req.body?.to);
      const subject =
        typeof req.body?.subject === 'string'
          ? req.body.subject.replace(/[\r\n]+/g, ' ').trim().slice(0, 200)
          : '';
      const message =
        typeof req.body?.message === 'string' ? req.body.message.trim().slice(0, 20000) : '';

      if (invalidEmails.length > 0) {
        if (isMultipart) await storage.removeTempFiles(multipartFiles);
        return res.status(400).json({
          error: `Invalid email address: ${invalidEmails.join(', ')}`,
        });
      }

      if (recipients.length === 0) {
        if (isMultipart) await storage.removeTempFiles(multipartFiles);
        return res.status(400).json({
          error: 'Please enter at least one recipient email address.',
        });
      }

      if (recipients.length > maxRecipients) {
        if (isMultipart) await storage.removeTempFiles(multipartFiles);
        return res.status(400).json({
          error: `You can send to at most ${maxRecipients} recipients per email.`,
        });
      }

      let files = multipartFiles;
      let stagedIds = [];

      if (!isMultipart) {
        const rawIds = req.body?.uploadIds;
        if (Array.isArray(rawIds)) {
          stagedIds = [...new Set(rawIds.map((id) => String(id || '').trim()).filter(Boolean))];
        }
        if (stagedIds.length > maxFiles) {
          return res.status(400).json({
            error: `You can attach up to ${maxFiles} files per email.`,
          });
        }
        if (stagedIds.length > 0) {
          files = await storage.getStagedFiles(stagedIds);
        }
      }

      if (files.length === 0) {
        return res.status(400).json({
          error: 'Please attach at least one file to send.',
        });
      }

      const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
      if (totalBytes > maxTotalBytes) {
        if (isMultipart) await storage.removeTempFiles(multipartFiles);
        return res.status(413).json({
          error: `Total upload size exceeds ${maxTotalMb} MB.`,
        });
      }

      const quotaCheck = await quota.canSend(recipients.length);
      if (!quotaCheck.allowed) {
        if (isMultipart) await storage.removeTempFiles(multipartFiles);
        return res.status(429).json({
          error: 'Daily email limit reached. Please try again tomorrow.',
        });
      }

      const useLink = totalBytes > directAttachBytes || hasBlockedAttachmentExt(files);

      if (useLink) {
        if (isMultipart && !(await hasStorageCapacity(0))) {
          await storage.removeTempFiles(multipartFiles);
          return res.status(507).json({
            error: 'Server storage is currently full. Please try again later.',
          });
        }

        const batch = await storage.saveBatch({
          files,
          subject,
          ttlHours: linkTtlHours,
          preserveSource: !isMultipart && stagedIds.length > 0,
        });
        const downloadUrl = `${getBaseUrl(req, options.baseUrl)}/d/${batch.token}`;

        try {
          const result = await emailSender({
            to: recipients,
            subject,
            message,
            files: batch.files,
            downloadUrl,
            expiresAt: batch.expiresAt,
          });

          await quota.recordSend(recipients.length);
          if (stagedIds.length > 0) {
            await storage.deleteStagedFiles(stagedIds).catch((cleanupErr) => {
              console.warn('Staged cleanup warning:', cleanupErr.message);
            });
          }

          return res.json({
            ok: true,
            to: recipients,
            fileCount: batch.files.length,
            totalBytes: batch.totalBytes,
            deliveryType: 'link',
            downloadUrl,
            expiresAt: batch.expiresAt,
            mode: result.mode,
            messageId: result.messageId,
            previewUrl: result.previewUrl,
          });
        } catch (err) {
          await storage.deleteBatch(batch.token).catch(() => {});
          throw err;
        }
      }

      try {
        const result = await emailSender({
          to: recipients,
          subject,
          message,
          files,
        });

        await quota.recordSend(recipients.length);
        if (stagedIds.length > 0) {
          await storage.deleteStagedFiles(stagedIds).catch((cleanupErr) => {
            console.warn('Staged cleanup warning:', cleanupErr.message);
          });
        }

        return res.json({
          ok: true,
          to: recipients,
          fileCount: files.length,
          totalBytes,
          deliveryType: 'attachment',
          downloadUrl: null,
          expiresAt: null,
          mode: result.mode,
          messageId: result.messageId,
          previewUrl: result.previewUrl,
        });
      } finally {
        if (isMultipart) {
          await storage.removeTempFiles(multipartFiles);
        }
      }
    } catch (err) {
      if (isMultipart) {
        await storage.removeTempFiles(multipartFiles);
      }
      if (err && err.code === 'STAGED_NOT_FOUND') {
        return res.status(400).json({ error: err.message });
      }
      if (err && (err.$metadata || err.Code)) {
        console.error('Cloud storage error during send:', err);
        const msg = /cap exceeded/i.test(err.message || '')
          ? 'Cloud storage daily transaction cap reached. Please try again after 00:00 UTC.'
          : 'Could not prepare files in cloud storage. Please try again.';
        return res.status(503).json({ error: msg });
      }
      console.error('Failed to send email:', err);
      return res.status(502).json({
        error: formatMailerError(err),
      });
    }
  }

  app.post('/api/send', sendLimiter, (req, res) => {
    if (req.is('multipart/form-data')) {
      let aborted = false;
      req.on('aborted', () => {
        aborted = true;
        cleanupPendingTempPaths(req).catch(() => {});
      });

      upload.array('files', maxFiles)(req, res, async (uploadErr) => {
        const files = Array.isArray(req.files) ? req.files : [];
        if (aborted) {
          await cleanupPendingTempPaths(req);
          await storage.removeTempFiles(files);
          return;
        }
        if (uploadErr) {
          await cleanupPendingTempPaths(req);
          await storage.removeTempFiles(files);
          if (uploadErr instanceof multer.MulterError) {
            if (uploadErr.code === 'LIMIT_FILE_SIZE') {
              return res.status(413).json({
                error: `Files exceed the ${maxTotalMb} MB upload limit.`,
              });
            }
            if (uploadErr.code === 'LIMIT_FILE_COUNT' || uploadErr.code === 'LIMIT_UNEXPECTED_FILE') {
              return res.status(400).json({
                error: `You can attach up to ${maxFiles} files per email.`,
              });
            }
          }
          return res.status(400).json({
            error: uploadErr.message || 'Could not process uploaded files.',
          });
        }
        return handleSendRequest(req, res, files);
      });
      return;
    }

    handleSendRequest(req, res, []);
  });

  app.get('/api/batches/:token', async (req, res) => {
    try {
      const batch = await storage.getBatch(req.params.token);
      if (!batch) {
        return res.status(404).json({
          error: 'This download link has expired or does not exist.',
        });
      }

      return res.json({
        ok: true,
        token: batch.token,
        subject: batch.subject,
        createdAt: batch.createdAt,
        expiresAt: batch.expiresAt,
        totalBytes: batch.totalBytes,
        zipUrl: batch.files.length > 1 ? `/d/${batch.token}/zip` : null,
        files: batch.files.map((file) => ({
          id: file.id,
          name: file.originalname,
          size: file.size,
          downloadUrl: `/d/${batch.token}/files/${encodeURIComponent(file.id)}`,
        })),
      });
    } catch (err) {
      console.error('Failed to load batch:', err);
      return res.status(500).json({ error: 'Could not load download details.' });
    }
  });

  app.get('/d/:token', (_req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'download.html'));
  });

  app.get('/d/:token/zip', async (req, res) => {
    try {
      const batch = await storage.getBatch(req.params.token);
      if (!batch) {
        return res.status(404).send('This download link has expired or does not exist.');
      }

      const safeTitle = (batch.subject || 'oxysend-files')
        .replace(/[^a-zA-Z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60) || 'oxysend-files';

      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${safeTitle}.zip"`);

      const archive = new ZipArchive({ zlib: { level: 1 } });

      res.on('close', () => {
        if (!res.writableFinished) {
          archive.abort();
        }
      });

      archive.on('error', (err) => {
        console.error('ZIP archive error:', err);
        if (!res.headersSent) {
          res.status(500).send('Could not build ZIP archive.');
        } else {
          res.end();
        }
      });

      archive.pipe(res);

      const usedZipNames = new Set();
      for (const file of batch.files) {
        const stream = await storage.getBatchFileStream(batch, file);
        if (!stream) continue;

        const leafName = String(file.originalname || 'file').split(/[/\\]/).pop() || 'file';
        const ext = path.extname(leafName);
        const stem = path.basename(leafName, ext) || 'file';
        let zipEntryName = leafName;
        let suffix = 1;
        while (usedZipNames.has(zipEntryName.toLowerCase())) {
          zipEntryName = `${stem} (${suffix})${ext}`;
          suffix += 1;
        }
        usedZipNames.add(zipEntryName.toLowerCase());

        archive.append(stream, { name: zipEntryName });
      }

      await archive.finalize();
      return undefined;
    } catch (err) {
      console.error('ZIP download error:', err);
      if (!res.headersSent) {
        return res.status(500).send('Could not download files as ZIP.');
      }
      return undefined;
    }
  });

  app.get('/d/:token/files/:fileId', async (req, res) => {
    try {
      const batch = await storage.getBatch(req.params.token);
      if (!batch) {
        return res.status(404).send('This download link has expired or does not exist.');
      }

      const file = batch.files.find((item) => item.id === req.params.fileId);
      if (!file) {
        return res.status(404).send('File not found in this upload.');
      }

      const downloadTarget = await storage.getBatchFileDownload(batch, file);
      if (!downloadTarget) {
        return res.status(404).send('File not found.');
      }

      if (downloadTarget.type === 'redirect') {
        return res.redirect(302, downloadTarget.url);
      }

      return res.download(downloadTarget.path, downloadTarget.filename, (err) => {
        if (err && !res.headersSent) {
          res.status(404).send('File is no longer available.');
        }
      });
    } catch (err) {
      console.error('File download error:', err);
      if (!res.headersSent) {
        return res.status(500).send('Could not download file.');
      }
      return undefined;
    }
  });

  app.locals.storage = storage;
  app.locals.quota = quota;
  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  const app = createApp();
  const { storage } = app.locals;

  storage.cleanupExpiredBatches().catch((err) => {
    console.warn('Initial cleanup warning:', err.message);
  });

  const cleanupInterval = setInterval(() => {
    storage.cleanupExpiredBatches().catch((err) => {
      console.warn('Scheduled cleanup warning:', err.message);
    });
  }, 30 * 60 * 1000);
  cleanupInterval.unref();

  const server = app.listen(port, async () => {
    const mode = getDeliveryMode();
    const modeLabels = {
      smtp: 'SMTP configured',
      'brevo-api': 'Brevo HTTPS API configured',
      gmail: 'Gmail SMTP configured',
      preview: 'Test preview mode (Ethereal)',
    };
    const label = modeLabels[mode] || modeLabels.preview;

    console.log(`OxySend running at http://localhost:${port} [${label} | storage: ${storage.driver}]`);
    if (mode === 'smtp' && hasSmtpConfig()) {
      try {
        await verifySmtpConnection();
        console.log('SMTP connection verified.');
      } catch (err) {
        console.warn('SMTP verification failed:', err.message);
      }
    }
  });

  function shutdown(signal) {
    console.log(`Received ${signal}, shutting down OxySend...`);
    clearInterval(cleanupInterval);
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = { createApp, MAX_FILES, MAX_RECIPIENTS };
