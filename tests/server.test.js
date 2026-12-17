const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createApp } = require('../server');
const { encodeContentDisposition, resolveS3Config } = require('../src/r2Storage');
const {
  isValidEmail,
  parseRecipients,
  parseFromAddress,
  hasBlockedAttachmentExt,
  escapeHtml,
  getDeliveryMode,
  getGmailCredentials,
  buildEmailContent,
  formatMailerError,
  sendEmail,
} = require('../src/mailer');

async function startTestServer(options = {}) {
  const storageDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'oxysend-test-'));
  const app = createApp({
    rateLimitMax: 100,
    storageDir,
    storageDriver: 'local',
    baseUrl: '',
    ...options,
  });

  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        server,
        storageDir,
        storage: app.locals.storage,
        quota: app.locals.quota,
        baseUrl: `http://127.0.0.1:${port}`,
        async close() {
          await new Promise((done) => server.close(done));
          await fsp.rm(storageDir, { recursive: true, force: true });
        },
      });
    });
  });
}

test('isValidEmail supports subdomains, + tags, and rejects invalid addresses', () => {
  assert.equal(isValidEmail('alice@example.com'), true);
  assert.equal(isValidEmail('bob+work@mail.sub.domain.co.uk'), true);
  assert.equal(isValidEmail('ops_1@us-east.corp.io'), true);
  assert.equal(isValidEmail('not-an-email'), false);
  assert.equal(isValidEmail('user@localhost'), false);
  assert.equal(isValidEmail('bad@example.com\nBcc:evil@example.com'), false);
  assert.equal(isValidEmail('.leading@example.com'), false);
  assert.equal(isValidEmail('two..dots@example.com'), false);
});

test('parseRecipients handles multiple domains, separators, deduplication, and invalid entries', () => {
  const parsed = parseRecipients(
    'Alice@corp.io, bob@mail.dept.edu; ALICE@corp.io\ncharlie+dev@sub.example.org invalid-addr'
  );
  assert.deepEqual(parsed.valid, [
    'Alice@corp.io',
    'bob@mail.dept.edu',
    'charlie+dev@sub.example.org',
  ]);
  assert.deepEqual(parsed.invalid, ['invalid-addr']);

  const jsonParsed = parseRecipients(JSON.stringify(['a@one.io', 'b@sub.two.co.uk']));
  assert.deepEqual(jsonParsed.valid, ['a@one.io', 'b@sub.two.co.uk']);
  assert.deepEqual(jsonParsed.invalid, []);
});

test('buildEmailContent escapes HTML and includes download link when provided', () => {
  const content = buildEmailContent({
    subject: 'Test\r\nHeader',
    message: '<script>alert(1)</script>',
    files: [{ originalname: '<b>doc</b>.txt', size: 512 }],
    downloadUrl: 'https://oxysend.example/d/abc123',
    expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  });

  assert.equal(content.subject, 'Test Header');
  assert.ok(!content.html.includes('<script>'));
  assert.ok(content.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(content.html.includes('&lt;b&gt;doc&lt;/b&gt;.txt'));
  assert.ok(content.html.includes('https://oxysend.example/d/abc123'));
  assert.ok(content.text.includes('https://oxysend.example/d/abc123'));
  assert.equal(escapeHtml('a&b"c'), 'a&amp;b&quot;c');
  assert.equal(hasBlockedAttachmentExt([{ originalname: 'run.exe' }]), true);
  assert.equal(hasBlockedAttachmentExt([{ originalname: 'report.pdf' }]), false);
});

test('GET /api/config returns updated limits and link settings', async () => {
  const ctx = await startTestServer({ maxTotalMb: 500, directAttachMb: 15, linkTtlHours: 24 });
  try {
    const res = await fetch(`${ctx.baseUrl}/api/config`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.maxTotalMb, 500);
    assert.equal(body.directAttachMb, 15);
    assert.equal(body.linkTtlHours, 24);
    assert.equal(body.maxFiles, 20);
    assert.equal(body.maxRecipients, 10);
  } finally {
    await ctx.close();
  }
});

test('POST /api/send validates multiple recipients and cleans up temp files on error', async () => {
  const ctx = await startTestServer({
    sendEmail: async () => ({ messageId: 'test-id', mode: 'smtp', previewUrl: null }),
  });

  try {
    const badEmailForm = new FormData();
    badEmailForm.append('to', 'good@mail.company.io, bad-email');
    badEmailForm.append('files', new Blob(['hello'], { type: 'text/plain' }), 'hello.txt');

    const badEmailRes = await fetch(`${ctx.baseUrl}/api/send`, {
      method: 'POST',
      body: badEmailForm,
    });
    assert.equal(badEmailRes.status, 400);
    const badBody = await badEmailRes.json();
    assert.ok(badBody.error.includes('bad-email'));

    // Verify temp directory was cleaned up after rejected request
    const leftoverTmp = await fsp.readdir(ctx.storage.tmpDir);
    assert.equal(leftoverTmp.length, 0);
  } finally {
    await ctx.close();
  }
});

test('POST /api/send sends small files as direct attachments to multiple subdomain recipients', async () => {
  let captured = null;
  const ctx = await startTestServer({
    directAttachMb: 15,
    sendEmail: async (payload) => {
      captured = payload;
      assert.ok(fs.existsSync(payload.files[0].path));
      return {
        messageId: '<mock-123@oxysend>',
        mode: 'preview',
        previewUrl: 'https://ethereal.email/message/mock-123',
      };
    },
  });

  try {
    const form = new FormData();
    form.append('to', 'alice@mail.company.co.uk, bob+files@eng.uni.edu');
    form.append('subject', 'Specs');
    form.append('message', 'Check these out.');
    form.append('files', new Blob(['file one'], { type: 'text/plain' }), 'notes.txt');

    const res = await fetch(`${ctx.baseUrl}/api/send`, { method: 'POST', body: form });
    assert.equal(res.status, 200);
    const body = await res.json();

    assert.equal(body.ok, true);
    assert.equal(body.deliveryType, 'attachment');
    assert.deepEqual(body.to, ['alice@mail.company.co.uk', 'bob+files@eng.uni.edu']);
    assert.equal(body.downloadUrl, null);
    assert.deepEqual(captured.to, ['alice@mail.company.co.uk', 'bob+files@eng.uni.edu']);

    // Temp files must be deleted after direct attachment send completes
    const leftoverTmp = await fsp.readdir(ctx.storage.tmpDir);
    assert.equal(leftoverTmp.length, 0);
  } finally {
    await ctx.close();
  }
});

test('POST /api/send creates a 24h download batch for files exceeding directAttachMb and serves downloads', async () => {
  let captured = null;
  const ctx = await startTestServer({
    maxTotalMb: 1,
    directAttachMb: 0.001, // 1048 bytes threshold
    linkTtlHours: 24,
    sendEmail: async (payload) => {
      captured = payload;
      return { messageId: '<mock-link@oxysend>', mode: 'smtp', previewUrl: null };
    },
  });

  try {
    const payloadText = 'A'.repeat(2500);
    const form = new FormData();
    form.append('to', 'team@sub.domain.org');
    form.append('subject', 'Large archive');
    form.append('files', new Blob([payloadText], { type: 'text/plain' }), 'large.txt');

    const res = await fetch(`${ctx.baseUrl}/api/send`, { method: 'POST', body: form });
    assert.equal(res.status, 200);
    const body = await res.json();

    assert.equal(body.ok, true);
    assert.equal(body.deliveryType, 'link');
    assert.ok(body.downloadUrl.startsWith(`${ctx.baseUrl}/d/`));
    assert.ok(captured.downloadUrl === body.downloadUrl);

    const token = body.downloadUrl.split('/d/')[1];

    // Metadata endpoint works
    const metaRes = await fetch(`${ctx.baseUrl}/api/batches/${token}`);
    assert.equal(metaRes.status, 200);
    const metaBody = await metaRes.json();
    assert.equal(metaBody.subject, 'Large archive');
    assert.equal(metaBody.files.length, 1);
    assert.equal(metaBody.files[0].name, 'large.txt');

    // File download endpoint streams exact contents
    const dlRes = await fetch(`${ctx.baseUrl}${metaBody.files[0].downloadUrl}`);
    assert.equal(dlRes.status, 200);
    const downloadedText = await dlRes.text();
    assert.equal(downloadedText, payloadText);

    // Download HTML page loads cleanly
    const pageRes = await fetch(`${ctx.baseUrl}/d/${token}`);
    assert.equal(pageRes.status, 200);
  } finally {
    await ctx.close();
  }
});

test('Expired batches return 404 and are deleted by cleanupExpiredBatches', async () => {
  const ctx = await startTestServer({
    maxTotalMb: 1,
    directAttachMb: 0.0005,
    linkTtlHours: -1, // immediately expired
    sendEmail: async () => ({ messageId: 'id', mode: 'smtp', previewUrl: null }),
  });

  try {
    const form = new FormData();
    form.append('to', 'user@example.com');
    form.append('files', new Blob(['x'.repeat(1200)], { type: 'text/plain' }), 'expired.txt');

    const res = await fetch(`${ctx.baseUrl}/api/send`, { method: 'POST', body: form });
    assert.equal(res.status, 200);
    const body = await res.json();
    const token = body.downloadUrl.split('/d/')[1];

    const metaRes = await fetch(`${ctx.baseUrl}/api/batches/${token}`);
    assert.equal(metaRes.status, 404);

    // Batch folder should be removed on access when expired
    const remaining = await fsp.readdir(ctx.storage.batchesDir);
    assert.equal(remaining.length, 0);
  } finally {
    await ctx.close();
  }
});

test('Pre-upload via POST /api/uploads, delete via DELETE, and instant send via JSON uploadIds', async () => {
  let captured = null;
  const ctx = await startTestServer({
    directAttachMb: 15,
    sendEmail: async (payload) => {
      captured = payload;
      return { messageId: '<staged-1@oxysend>', mode: 'preview', previewUrl: null };
    },
  });

  try {
    // 1. Pre-upload two files
    const up1Form = new FormData();
    up1Form.append('file', new Blob(['alpha content'], { type: 'text/plain' }), 'alpha.txt');
    const up1Res = await fetch(`${ctx.baseUrl}/api/uploads`, { method: 'POST', body: up1Form });
    assert.equal(up1Res.status, 200);
    const up1 = await up1Res.json();
    assert.equal(up1.ok, true);
    assert.equal(up1.name, 'alpha.txt');

    const up2Form = new FormData();
    up2Form.append('file', new Blob(['beta content'], { type: 'text/plain' }), 'beta.txt');
    const up2Res = await fetch(`${ctx.baseUrl}/api/uploads`, { method: 'POST', body: up2Form });
    const up2 = await up2Res.json();

    // 2. Delete second file before sending
    const delRes = await fetch(`${ctx.baseUrl}/api/uploads/${up2.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);

    // 3. Send immediately with remaining uploadId
    const sendRes = await fetch(`${ctx.baseUrl}/api/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: ['one@company.io', 'two@dept.uni.edu'],
        subject: 'Instant send',
        message: 'Pre-uploaded!',
        uploadIds: [up1.id],
      }),
    });
    assert.equal(sendRes.status, 200);
    const sendBody = await sendRes.json();
    assert.equal(sendBody.ok, true);
    assert.equal(sendBody.fileCount, 1);
    assert.equal(sendBody.deliveryType, 'attachment');
    assert.equal(captured.files[0].originalname, 'alpha.txt');

    // Staged files should be cleaned up after send
    const remainingStaged = await fsp.readdir(ctx.storage.stagedDir);
    assert.equal(remainingStaged.length, 0);
  } finally {
    await ctx.close();
  }
});

test('Multi-file download batch exposes zipUrl and streams a valid ZIP from GET /d/:token/zip', async () => {
  const ctx = await startTestServer({
    maxTotalMb: 1,
    directAttachMb: 0.001,
    sendEmail: async () => ({ messageId: '<zip-test@oxysend>', mode: 'smtp', previewUrl: null }),
  });

  try {
    const form = new FormData();
    form.append('to', 'user@company.io');
    form.append('subject', 'Project Bundle');
    form.append('files', new Blob(['x'.repeat(800)], { type: 'text/plain' }), 'one.txt');
    form.append('files', new Blob(['y'.repeat(800)], { type: 'text/plain' }), 'one.txt');

    const res = await fetch(`${ctx.baseUrl}/api/send`, { method: 'POST', body: form });
    assert.equal(res.status, 200);
    const body = await res.json();
    const token = body.downloadUrl.split('/d/')[1];

    const metaRes = await fetch(`${ctx.baseUrl}/api/batches/${token}`);
    assert.equal(metaRes.status, 200);
    const meta = await metaRes.json();
    assert.equal(meta.zipUrl, `/d/${token}/zip`);

    const zipRes = await fetch(`${ctx.baseUrl}${meta.zipUrl}`);
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers.get('content-type'), 'application/zip');
    const buf = Buffer.from(await zipRes.arrayBuffer());
    // Standard ZIP local file header starts with PK\x03\x04
    assert.equal(buf[0], 0x50);
    assert.equal(buf[1], 0x4b);
    assert.equal(buf[2], 0x03);
    assert.equal(buf[3], 0x04);
  } finally {
    await ctx.close();
  }
});

test('GET /api/health returns quota and storage status with security headers', async () => {
  const ctx = await startTestServer({
    dailyEmailLimit: 250,
    maxStorageMb: 4096,
  });

  try {
    const res = await fetch(`${ctx.baseUrl}/api/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('x-powered-by'), null);

    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.dailyEmailLimit, 250);
    assert.equal(body.dailyEmailRemaining, 250);
    assert.equal(body.maxStorageMb, 4096);
    assert.equal(typeof body.storageUsedMb, 'number');

    const pingGet = await fetch(`${ctx.baseUrl}/api/ping`);
    assert.equal(pingGet.status, 200);
    const pingBody = await pingGet.json();
    assert.equal(pingBody.ok, true);
    assert.equal(typeof pingBody.ts, 'number');

    const pingHead = await fetch(`${ctx.baseUrl}/api/ping`, { method: 'HEAD' });
    assert.equal(pingHead.status, 200);
  } finally {
    await ctx.close();
  }
});

test('Global daily email quota blocks sends past limit and ignores failed sends', async () => {
  let shouldFail = true;
  const ctx = await startTestServer({
    dailyEmailLimit: 2,
    sendEmail: async () => {
      if (shouldFail) throw new Error('Transient SMTP failure');
      return { messageId: 'ok-id', mode: 'smtp', previewUrl: null };
    },
  });

  try {
    // 1. Failed send must NOT consume daily quota
    const failForm = new FormData();
    failForm.append('to', 'a@example.com, b@example.com');
    failForm.append('files', new Blob(['hi'], { type: 'text/plain' }), 'hi.txt');
    const failRes = await fetch(`${ctx.baseUrl}/api/send`, { method: 'POST', body: failForm });
    assert.equal(failRes.status, 502);

    let health = await (await fetch(`${ctx.baseUrl}/api/health`)).json();
    assert.equal(health.dailyEmailRemaining, 2);

    // 2. Successful send to 2 recipients uses remaining 2 quota
    shouldFail = false;
    const okForm = new FormData();
    okForm.append('to', 'a@example.com, b@example.com');
    okForm.append('files', new Blob(['hi'], { type: 'text/plain' }), 'hi.txt');
    const okRes = await fetch(`${ctx.baseUrl}/api/send`, { method: 'POST', body: okForm });
    assert.equal(okRes.status, 200);

    health = await (await fetch(`${ctx.baseUrl}/api/health`)).json();
    assert.equal(health.dailyEmailRemaining, 0);

    // 3. Next send is blocked with 429
    const blockedForm = new FormData();
    blockedForm.append('to', 'c@example.com');
    blockedForm.append('files', new Blob(['hi'], { type: 'text/plain' }), 'hi.txt');
    const blockedRes = await fetch(`${ctx.baseUrl}/api/send`, { method: 'POST', body: blockedForm });
    assert.equal(blockedRes.status, 429);
  } finally {
    await ctx.close();
  }
});

test('Storage cap rejects uploads exceeding maxStorageMb with 507 and cleans up tmp', async () => {
  const ctx = await startTestServer({
    maxTotalMb: 1,
    maxStorageMb: 0.002, // ~2097 bytes total disk cap
  });

  try {
    const firstForm = new FormData();
    firstForm.append('file', new Blob(['a'.repeat(1500)], { type: 'text/plain' }), 'first.txt');
    const res1 = await fetch(`${ctx.baseUrl}/api/uploads`, { method: 'POST', body: firstForm });
    assert.equal(res1.status, 200);

    const secondForm = new FormData();
    secondForm.append('file', new Blob(['b'.repeat(1500)], { type: 'text/plain' }), 'second.txt');
    const res2 = await fetch(`${ctx.baseUrl}/api/uploads`, { method: 'POST', body: secondForm });
    assert.equal(res2.status, 507);

    const tmpEntries = await fsp.readdir(ctx.storage.tmpDir);
    assert.equal(tmpEntries.length, 0);
  } finally {
    await ctx.close();
  }
});

test('Retry safety preserves staged files when link-email delivery fails and deduplicates uploadIds', async () => {
  let attempt = 0;
  let capturedFiles = [];
  const ctx = await startTestServer({
    directAttachMb: 0.0005, // force download link
    sendEmail: async (payload) => {
      attempt += 1;
      if (attempt === 1) throw new Error('SMTP temporary glitch');
      capturedFiles = payload.files;
      return { messageId: 'retry-ok', mode: 'smtp', previewUrl: null };
    },
  });

  try {
    const upForm = new FormData();
    upForm.append('file', new Blob(['z'.repeat(1200)], { type: 'text/plain' }), 'bundle.txt');
    const upRes = await fetch(`${ctx.baseUrl}/api/uploads`, { method: 'POST', body: upForm });
    const up = await upRes.json();

    // First send fails -> staged file must survive so user can retry immediately
    const failRes = await fetch(`${ctx.baseUrl}/api/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: 'user@sub.company.io',
        uploadIds: [up.id, up.id], // duplicate IDs should also be deduplicated
      }),
    });
    assert.equal(failRes.status, 502);
    const failedBatches = await fsp.readdir(ctx.storage.batchesDir);
    assert.equal(failedBatches.length, 0);

    // Retry with same uploadId succeeds
    const retryRes = await fetch(`${ctx.baseUrl}/api/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: 'user@sub.company.io',
        uploadIds: [up.id, up.id],
      }),
    });
    assert.equal(retryRes.status, 200);
    const retryBody = await retryRes.json();
    assert.equal(retryBody.fileCount, 1);
    assert.equal(capturedFiles.length, 1);

    // After success, staged dir is cleaned and batch exists for downloads
    const stagedRemaining = await fsp.readdir(ctx.storage.stagedDir);
    assert.equal(stagedRemaining.length, 0);

    const dlRes = await fetch(`${ctx.baseUrl}${retryBody.downloadUrl.replace(ctx.baseUrl, '')}/files/1`);
    assert.equal(dlRes.status, 200);
    assert.equal(await dlRes.text(), 'z'.repeat(1200));
  } finally {
    await ctx.close();
  }
});

test('Boundary values: email lengths, domain labels, and TLD rules', () => {
  const local64 = 'a'.repeat(64);
  const local65 = 'a'.repeat(65);
  const label63 = 'b'.repeat(63);
  const label64 = 'b'.repeat(64);

  assert.equal(isValidEmail(`${local64}@example.com`), true);
  assert.equal(isValidEmail(`${local65}@example.com`), false);
  assert.equal(isValidEmail(`u@${label63}.com`), true);
  assert.equal(isValidEmail(`u@${label64}.com`), false);

  // 254 total chars valid vs 255 invalid (64 + 1 + 63 + 1 + 63 + 1 + 57 + 4 = 254)
  const domain189 = `${label63}.${label63}.${'c'.repeat(57)}.com`;
  assert.equal(`${local64}@${domain189}`.length, 254);
  assert.equal(isValidEmail(`${local64}@${domain189}`), true);
  assert.equal(isValidEmail(`${local64}@${domain189}x`), false);

  assert.equal(isValidEmail('a@b.io'), true);
  assert.equal(isValidEmail('a@b.c'), false);
  assert.equal(isValidEmail('a@123.456'), false);
  assert.equal(isValidEmail('a@-bad.com'), false);
  assert.equal(isValidEmail('a@bad-.com'), false);
});

test('Boundary values: recipient count limit, case deduplication, and file count limit', async () => {
  const ctx = await startTestServer({
    maxRecipients: 3,
    maxFiles: 2,
    sendEmail: async () => ({ messageId: 'ok', mode: 'smtp', previewUrl: null }),
  });

  try {
    // 4 inputs with 1 case-duplicate deduplicate to 3 (exact maxRecipients boundary -> passes)
    const exactForm = new FormData();
    exactForm.append('to', 'A@x.io, b@y.io, c@z.io, a@x.io');
    exactForm.append('files', new Blob(['1'], { type: 'text/plain' }), 'f1.txt');
    exactForm.append('files', new Blob(['2'], { type: 'text/plain' }), 'f2.txt');
    const okRes = await fetch(`${ctx.baseUrl}/api/send`, { method: 'POST', body: exactForm });
    assert.equal(okRes.status, 200);

    // 4 unique recipients exceeds maxRecipients=3 -> 400
    const overRecipForm = new FormData();
    overRecipForm.append('to', 'a@x.io, b@y.io, c@z.io, d@w.io');
    overRecipForm.append('files', new Blob(['1'], { type: 'text/plain' }), 'f1.txt');
    const overRecipRes = await fetch(`${ctx.baseUrl}/api/send`, { method: 'POST', body: overRecipForm });
    assert.equal(overRecipRes.status, 400);

    // 3 files exceeds maxFiles=2 -> 400 and temp files cleaned
    const overFilesForm = new FormData();
    overFilesForm.append('to', 'a@x.io');
    overFilesForm.append('files', new Blob(['1'], { type: 'text/plain' }), 'f1.txt');
    overFilesForm.append('files', new Blob(['2'], { type: 'text/plain' }), 'f2.txt');
    overFilesForm.append('files', new Blob(['3'], { type: 'text/plain' }), 'f3.txt');
    const overFilesRes = await fetch(`${ctx.baseUrl}/api/send`, { method: 'POST', body: overFilesForm });
    assert.equal(overFilesRes.status, 400);

    const tmpLeftover = await fsp.readdir(ctx.storage.tmpDir);
    assert.equal(tmpLeftover.length, 0);
  } finally {
    await ctx.close();
  }
});

test('Boundary values: directAttachMb exact threshold, +1 byte link switch, 0-byte file, and blocked extensions', async () => {
  const exactBytes = 1024;
  const thresholdMb = exactBytes / (1024 * 1024);
  const ctx = await startTestServer({
    maxTotalMb: 1,
    directAttachMb: thresholdMb,
    sendEmail: async () => ({ messageId: 'ok', mode: 'smtp', previewUrl: null }),
  });

  try {
    // 0-byte file -> direct attachment
    const emptyForm = new FormData();
    emptyForm.append('to', 'u@example.com');
    emptyForm.append('files', new Blob([], { type: 'text/plain' }), 'empty.txt');
    const emptyRes = await (await fetch(`${ctx.baseUrl}/api/send`, { method: 'POST', body: emptyForm })).json();
    assert.equal(emptyRes.deliveryType, 'attachment');
    assert.equal(emptyRes.totalBytes, 0);

    // Exact 1024 bytes -> direct attachment
    const atLimitForm = new FormData();
    atLimitForm.append('to', 'u@example.com');
    atLimitForm.append('files', new Blob(['a'.repeat(1024)], { type: 'text/plain' }), 'exact.txt');
    const atLimitRes = await (await fetch(`${ctx.baseUrl}/api/send`, { method: 'POST', body: atLimitForm })).json();
    assert.equal(atLimitRes.deliveryType, 'attachment');

    // 1025 bytes (boundary + 1) -> switches to download link
    const overLimitForm = new FormData();
    overLimitForm.append('to', 'u@example.com');
    overLimitForm.append('files', new Blob(['a'.repeat(1025)], { type: 'text/plain' }), 'over.txt');
    const overLimitRes = await (await fetch(`${ctx.baseUrl}/api/send`, { method: 'POST', body: overLimitForm })).json();
    assert.equal(overLimitRes.deliveryType, 'link');

    // Tiny 10-byte .js file -> blocked attachment ext switches to download link
    const blockedExtForm = new FormData();
    blockedExtForm.append('to', 'u@example.com');
    blockedExtForm.append('files', new Blob(['console.log(1)'], { type: 'text/javascript' }), 'script.js');
    const blockedRes = await (await fetch(`${ctx.baseUrl}/api/send`, { method: 'POST', body: blockedExtForm })).json();
    assert.equal(blockedRes.deliveryType, 'link');
  } finally {
    await ctx.close();
  }
});

test('Edge cases: malformed JSON, invalid tokens, ZIP name collisions, and daily quota UTC day rollover', async () => {
  const ctx = await startTestServer({
    maxTotalMb: 1,
    directAttachMb: 0.0005,
    dailyEmailLimit: 1,
    sendEmail: async () => ({ messageId: 'ok', mode: 'smtp', previewUrl: null }),
  });

  try {
    // 1. Malformed JSON returns 400 JSON error (not HTML stack trace)
    const badJsonRes = await fetch(`${ctx.baseUrl}/api/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json',
    });
    assert.equal(badJsonRes.status, 400);
    const badJsonBody = await badJsonRes.json();
    assert.equal(badJsonBody.error, 'Invalid JSON request body.');

    // 2. Invalid/traversal tokens return 404 safely
    assert.equal((await fetch(`${ctx.baseUrl}/api/batches/not-a-valid-token`)).status, 404);
    assert.equal((await fetch(`${ctx.baseUrl}/d/not-a-valid-token/zip`)).status, 404);
    assert.equal((await fetch(`${ctx.baseUrl}/d/0123456789abcdef0123456789abcdef/files/1`)).status, 404);

    // 3. ZIP filename collision edge case: notes (1).txt + notes.txt + notes.txt
    const zipForm = new FormData();
    zipForm.append('to', 'user@example.com');
    zipForm.append('subject', 'Multi\r\nLine\r\nTitle');
    zipForm.append('files', new Blob(['a'.repeat(300)], { type: 'text/plain' }), 'notes (1).txt');
    zipForm.append('files', new Blob(['b'.repeat(300)], { type: 'text/plain' }), 'notes.txt');
    zipForm.append('files', new Blob(['c'.repeat(300)], { type: 'text/plain' }), 'notes.txt');
    const sendBody = await (await fetch(`${ctx.baseUrl}/api/send`, { method: 'POST', body: zipForm })).json();
    assert.equal(sendBody.deliveryType, 'link');
    const token = sendBody.downloadUrl.split('/d/')[1];
    const zipRes = await fetch(`${ctx.baseUrl}/d/${token}/zip`);
    assert.equal(zipRes.status, 200);

    // 4. Quota is now 0 remaining; simulate UTC day rollover by writing old date into quota.json
    const healthNow = await (await fetch(`${ctx.baseUrl}/api/health`)).json();
    assert.equal(healthNow.dailyEmailRemaining, 0);

    await fsp.writeFile(
      ctx.quota.filePath,
      JSON.stringify({ day: '2020-01-01', count: 999 }),
      'utf8'
    );
    const healthAfterRollover = await (await fetch(`${ctx.baseUrl}/api/health`)).json();
    assert.equal(healthAfterRollover.dailyEmailRemaining, 1);
  } finally {
    await ctx.close();
  }
});

test('parseFromAddress handles quoted names, plain emails, and fallback', () => {
  assert.deepEqual(parseFromAddress('"OxySend" <send@example.com>'), {
    name: 'OxySend',
    email: 'send@example.com',
  });
  assert.deepEqual(parseFromAddress('Team Mail <team@sub.example.co.uk>'), {
    name: 'Team Mail',
    email: 'team@sub.example.co.uk',
  });
  assert.deepEqual(parseFromAddress('<only@example.com>'), {
    email: 'only@example.com',
  });
  assert.deepEqual(parseFromAddress('plain@example.com'), {
    email: 'plain@example.com',
  });
  assert.deepEqual(parseFromAddress(''), {
    name: 'OxySend',
    email: 'noreply@oxysend.local',
  });
});

test('sendEmail delivers attachments and download links via Brevo HTTPS API', async () => {
  const prevFrom = process.env.MAIL_FROM;
  process.env.MAIL_FROM = '"OxySend" <verified@example.com>';
  const requests = [];

  try {
    const fakeFetch = async (url, init) => {
      requests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ messageId: '<brevo-api-1@brevo>' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    // 1. Direct attachment via Brevo API
    const attResult = await sendEmail(
      {
        to: ['a@company.io', 'b@dept.edu'],
        subject: 'Specs',
        message: 'Attached.',
        files: [{ originalname: 'hello.txt', size: 5, buffer: Buffer.from('hello') }],
      },
      {
        preferBrevoApi: true,
        brevoApiKey: 'xkeysib-test-key',
        fetchImpl: fakeFetch,
      }
    );

    assert.equal(attResult.mode, 'brevo-api');
    assert.equal(attResult.messageId, '<brevo-api-1@brevo>');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://api.brevo.com/v3/smtp/email');
    assert.equal(requests[0].headers['api-key'], 'xkeysib-test-key');
    assert.deepEqual(requests[0].body.sender, { name: 'OxySend', email: 'verified@example.com' });
    assert.deepEqual(requests[0].body.to, [{ email: 'a@company.io' }, { email: 'b@dept.edu' }]);
    assert.deepEqual(requests[0].body.attachment, [
      { name: 'hello.txt', content: Buffer.from('hello').toString('base64') },
    ]);

    // 2. Download link via Brevo API omits attachment array
    await sendEmail(
      {
        to: ['a@company.io'],
        subject: 'Big file',
        message: '',
        files: [{ originalname: 'big.zip', size: 5000, buffer: Buffer.from('z') }],
        downloadUrl: 'https://oxysend.example/d/abc',
        expiresAt: Date.now() + 3600_000,
      },
      {
        preferBrevoApi: true,
        brevoApiKey: 'xkeysib-test-key',
        fetchImpl: fakeFetch,
      }
    );

    assert.equal(requests.length, 2);
    assert.equal(requests[1].body.attachment, undefined);
    assert.ok(requests[1].body.htmlContent.includes('https://oxysend.example/d/abc'));
  } finally {
    if (prevFrom === undefined) delete process.env.MAIL_FROM;
    else process.env.MAIL_FROM = prevFrom;
  }
});

test('sendEmail falls back from SMTP to Brevo API on network/port block, but not on EAUTH', async () => {
  let apiCalls = 0;
  const fakeFetch = async () => {
    apiCalls += 1;
    return new Response(JSON.stringify({ messageId: '<fallback-ok>' }), { status: 201 });
  };

  // Network error (port 587 blocked) -> falls back to Brevo API
  const blockedTransporter = {
    async sendMail() {
      const err = new Error('connect ECONNREFUSED');
      err.code = 'ECONNREFUSED';
      throw err;
    },
  };

  const fallbackRes = await sendEmail(
    {
      to: ['user@example.com'],
      subject: 'Fallback test',
      message: 'Hi',
      files: [{ originalname: 'a.txt', size: 1, buffer: Buffer.from('a') }],
    },
    {
      transporter: blockedTransporter,
      mode: 'smtp',
      brevoApiKey: 'xkeysib-fallback',
      fetchImpl: fakeFetch,
    }
  );
  assert.equal(fallbackRes.mode, 'brevo-api');
  assert.equal(apiCalls, 1);

  // Auth error (EAUTH 535) -> must surface auth failure without masking via fallback
  const badAuthTransporter = {
    async sendMail() {
      const err = new Error('Invalid login');
      err.code = 'EAUTH';
      err.responseCode = 535;
      throw err;
    },
  };

  await assert.rejects(
    () =>
      sendEmail(
        {
          to: ['user@example.com'],
          subject: 'Auth test',
          message: 'Hi',
          files: [{ originalname: 'a.txt', size: 1, buffer: Buffer.from('a') }],
        },
        {
          transporter: badAuthTransporter,
          mode: 'smtp',
          brevoApiKey: 'xkeysib-fallback',
          fetchImpl: fakeFetch,
        }
      ),
    (err) => err.code === 'EAUTH'
  );
  assert.equal(apiCalls, 1);
});

test('Brevo API error mapping, getDeliveryMode, and BASE_URL edge cases', async () => {
  const api401 = Object.assign(new Error('Unauthorized'), { code: 'BREVO_API_ERROR', statusCode: 401 });
  const api413 = Object.assign(new Error('Too large'), { code: 'BREVO_API_ERROR', statusCode: 413 });
  const api429 = Object.assign(new Error('Rate limit'), { code: 'BREVO_API_ERROR', statusCode: 429 });
  const timeoutErr = Object.assign(new Error('Aborted'), { name: 'TimeoutError' });

  assert.ok(formatMailerError(api401).includes('BREVO_API_KEY'));
  assert.ok(formatMailerError(api413).includes('attachment size'));
  assert.ok(formatMailerError(api429).includes('rate limit'));
  assert.ok(formatMailerError(timeoutErr).includes('Timed out'));

  const envBackup = {
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS,
    BREVO_API_KEY: process.env.BREVO_API_KEY,
    MAIL_TRANSPORT: process.env.MAIL_TRANSPORT,
    BASE_URL: process.env.BASE_URL,
  };

  try {
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    delete process.env.MAIL_TRANSPORT;
    process.env.BREVO_API_KEY = 'xkeysib-mode-check';
    process.env.BASE_URL = '  https://oxysend.example///  ';

    assert.equal(getDeliveryMode(), 'brevo-api');

    const ctx = await startTestServer({
      directAttachMb: 0.0005,
      baseUrl: undefined,
      sendEmail: async () => ({ messageId: 'ok', mode: 'brevo-api', previewUrl: null }),
    });

    try {
      const cfg = await (await fetch(`${ctx.baseUrl}/api/config`)).json();
      assert.equal(cfg.mode, 'brevo-api');

      const health = await (await fetch(`${ctx.baseUrl}/api/health`)).json();
      assert.equal(health.mode, 'brevo-api');

      // BASE_URL trailing slashes and whitespace stripped cleanly
      const form = new FormData();
      form.append('to', 'u@example.com');
      form.append('files', new Blob(['x'.repeat(1000)], { type: 'text/plain' }), 'big.txt');
      const sendRes = await (await fetch(`${ctx.baseUrl}/api/send`, { method: 'POST', body: form })).json();
      assert.ok(sendRes.downloadUrl.startsWith('https://oxysend.example/d/'));
    } finally {
      await ctx.close();
    }
  } finally {
    for (const [key, val] of Object.entries(envBackup)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
});

function createMockR2Store() {
  const objects = new Map();

  async function readBody(body) {
    if (Buffer.isBuffer(body)) return body;
    if (typeof body === 'string') return Buffer.from(body, 'utf8');
    if (body instanceof Uint8Array) return Buffer.from(body);
    const chunks = [];
    for await (const chunk of body) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  const s3Client = {
    async send(command) {
      const name = command.constructor.name;
      const input = command.input || {};

      if (name === 'PutObjectCommand') {
        const buf = await readBody(input.Body);
        objects.set(input.Key, { body: buf, lastModified: new Date() });
        return {};
      }

      if (name === 'GetObjectCommand') {
        const item = objects.get(input.Key);
        if (!item) {
          const err = new Error('NoSuchKey');
          err.name = 'NoSuchKey';
          throw err;
        }
        return { Body: Readable.from(item.body) };
      }

      if (name === 'CopyObjectCommand') {
        const slashIdx = String(input.CopySource || '').indexOf('/');
        const rawSourceKey = decodeURIComponent(input.CopySource.slice(slashIdx + 1));
        const src = objects.get(rawSourceKey);
        if (!src) {
          const err = new Error('NoSuchKey');
          err.name = 'NoSuchKey';
          throw err;
        }
        objects.set(input.Key, { body: Buffer.from(src.body), lastModified: new Date() });
        return {};
      }

      if (name === 'ListObjectsV2Command') {
        const prefix = input.Prefix || '';
        const matching = [];
        for (const [Key, val] of objects.entries()) {
          if (Key.startsWith(prefix)) {
            matching.push({ Key, Size: val.body.length, LastModified: val.lastModified });
          }
        }
        return { Contents: matching, IsTruncated: false };
      }

      if (name === 'DeleteObjectsCommand') {
        for (const obj of input.Delete?.Objects || []) {
          objects.delete(obj.Key);
        }
        return {};
      }

      throw new Error(`Unexpected mock S3 command: ${name}`);
    },
  };

  return {
    objects,
    s3Client,
    async uploadFn({ Key, Body }) {
      const buf = await readBody(Body);
      objects.set(Key, { body: buf, lastModified: new Date() });
    },
    async getSignedUrlFn(_client, command) {
      const { Key, ResponseContentDisposition } = command.input;
      return `https://r2-presigned.example/${encodeURIComponent(Key)}?disposition=${encodeURIComponent(ResponseContentDisposition || '')}`;
    },
  };
}

test('Cloudflare R2 driver: pre-upload, delete, direct attachment via getBuffer/getStream, and zero local persistence', async () => {
  const mockR2 = createMockR2Store();
  let capturedEmailFiles = null;

  const ctx = await startTestServer({
    storageDriver: 'r2',
    r2: {
      bucket: 'test-bucket',
      accountId: 'acc123',
      accessKeyId: 'key',
      secretAccessKey: 'secret',
      s3Client: mockR2.s3Client,
      uploadFn: mockR2.uploadFn,
      getSignedUrlFn: mockR2.getSignedUrlFn,
    },
    directAttachMb: 15,
    sendEmail: async (payload) => {
      capturedEmailFiles = payload.files;
      const buf = await payload.files[0].getBuffer();
      assert.equal(buf.toString('utf8'), 'r2 direct bytes');
      return { messageId: 'r2-att-ok', mode: 'brevo-api', previewUrl: null };
    },
  });

  try {
    assert.equal(ctx.storage.driver, 'r2');
    const cfg = await (await fetch(`${ctx.baseUrl}/api/config`)).json();
    assert.equal(cfg.storageDriver, 'r2');

    // 1. Pre-upload two files -> stored in R2, local tmp stays empty
    const f1 = new FormData();
    f1.append('file', new Blob(['r2 direct bytes'], { type: 'text/plain' }), 'hello.txt');
    const up1 = await (await fetch(`${ctx.baseUrl}/api/uploads`, { method: 'POST', body: f1 })).json();
    assert.equal(up1.ok, true);

    const f2 = new FormData();
    f2.append('file', new Blob(['remove me'], { type: 'text/plain' }), 'trash.txt');
    const up2 = await (await fetch(`${ctx.baseUrl}/api/uploads`, { method: 'POST', body: f2 })).json();

    assert.equal((await fsp.readdir(ctx.storage.tmpDir)).length, 0);
    assert.equal(mockR2.objects.size, 4); // 2 files + 2 meta.json

    // 2. Delete second staged file -> removed from R2
    await fetch(`${ctx.baseUrl}/api/uploads/${up2.id}`, { method: 'DELETE' });
    assert.equal(mockR2.objects.size, 2);

    // 3. Send direct attachment using R2 staged file -> cleans up R2 staged objects
    const sendRes = await fetch(`${ctx.baseUrl}/api/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: 'user@company.io', uploadIds: [up1.id] }),
    });
    assert.equal(sendRes.status, 200);
    assert.equal(capturedEmailFiles.length, 1);
    assert.equal(mockR2.objects.size, 0);
  } finally {
    await ctx.close();
  }
});

test('Cloudflare R2 driver: large batch copy, retry safety, presigned redirect, ZIP stream, and expiry cleanup', async () => {
  const mockR2 = createMockR2Store();
  let attempt = 0;

  const ctx = await startTestServer({
    storageDriver: 'r2',
    r2: {
      bucket: 'test-bucket',
      accountId: 'acc123',
      accessKeyId: 'key',
      secretAccessKey: 'secret',
      s3Client: mockR2.s3Client,
      uploadFn: mockR2.uploadFn,
      getSignedUrlFn: mockR2.getSignedUrlFn,
    },
    maxTotalMb: 1,
    directAttachMb: 0.0005, // 524 bytes
    maxStorageMb: 0.01,
    sendEmail: async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('Transient error');
      return { messageId: 'r2-link-ok', mode: 'brevo-api', previewUrl: null };
    },
  });

  try {
    const f1 = new FormData();
    f1.append('file', new Blob(['A'.repeat(700)], { type: 'text/plain' }), 'my "report" (1).txt');
    const up1 = await (await fetch(`${ctx.baseUrl}/api/uploads`, { method: 'POST', body: f1 })).json();

    const f2 = new FormData();
    f2.append('file', new Blob(['B'.repeat(700)], { type: 'text/plain' }), 'café.txt');
    const up2 = await (await fetch(`${ctx.baseUrl}/api/uploads`, { method: 'POST', body: f2 })).json();

    // 1. First send fails -> R2 batch cleaned, R2 staged objects preserved for retry
    const failRes = await fetch(`${ctx.baseUrl}/api/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: 'team@sub.domain.org', uploadIds: [up1.id, up2.id] }),
    });
    assert.equal(failRes.status, 502);
    const batchKeysAfterFail = [...mockR2.objects.keys()].filter((k) => k.startsWith('batches/'));
    assert.equal(batchKeysAfterFail.length, 0);

    // 2. Retry succeeds -> staged cleaned, batch created in R2
    const okRes = await fetch(`${ctx.baseUrl}/api/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: 'team@sub.domain.org', uploadIds: [up1.id, up2.id] }),
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    const token = okBody.downloadUrl.split('/d/')[1];

    const stagedKeysAfterSend = [...mockR2.objects.keys()].filter((k) => k.startsWith('staged/'));
    assert.equal(stagedKeysAfterSend.length, 0);

    // 3. Individual file download redirects (302) to presigned R2 URL with encoded disposition
    const dlRes = await fetch(`${ctx.baseUrl}/d/${token}/files/1`, { redirect: 'manual' });
    assert.equal(dlRes.status, 302);
    const location = dlRes.headers.get('location');
    assert.ok(location.startsWith('https://r2-presigned.example/'));
    assert.ok(location.includes('filename'));

    assert.ok(encodeContentDisposition('résumé "final"\n.pdf').includes("filename*=UTF-8''"));

    // 4. Multi-file ZIP streams directly from R2 objects
    const zipRes = await fetch(`${ctx.baseUrl}/d/${token}/zip`);
    assert.equal(zipRes.status, 200);
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    assert.equal(zipBuf[0], 0x50);
    assert.equal(zipBuf[1], 0x4b);

    // 5. Expired batch in R2 is deleted on cleanupExpiredBatches()
    const metaKey = `batches/${token}/meta.json`;
    const meta = JSON.parse(mockR2.objects.get(metaKey).body.toString('utf8'));
    meta.expiresAt = Date.now() - 1000;
    mockR2.objects.get(metaKey).body = Buffer.from(JSON.stringify(meta), 'utf8');

    // Also insert an old orphaned R2 object without meta.json (> 1h old)
    mockR2.objects.set('staged/00000000000000000000000000000000/orphan.bin', {
      body: Buffer.from('orphan'),
      lastModified: new Date(Date.now() - 2 * 60 * 60 * 1000),
    });

    const cleaned = await ctx.storage.cleanupExpiredBatches();
    assert.equal(cleaned.removedBatches, 1);
    assert.equal(cleaned.removedStaged, 1);
    assert.equal(mockR2.objects.size, 0);
  } finally {
    await ctx.close();
  }
});

test('Gmail fallback: strips spaces in App Password, handles 90-day Brevo 401 expiry, and chained SMTP->API->Gmail fallback', async () => {
  assert.deepEqual(
    getGmailCredentials({ gmailUser: ' ops@gmail.com ', gmailAppPass: 'abcd efgh ijkl mnop' }),
    { user: 'ops@gmail.com', pass: 'abcdefghijklmnop' }
  );

  const sentViaGmail = [];
  const fakeGmailTransporter = {
    async sendMail(mail) {
      sentViaGmail.push(mail);
      return { messageId: '<gmail-ok@gmail.com>' };
    },
  };

  // 1. Brevo API returns 401 (expired key) -> falls back to Gmail cleanly
  const expiredApiFetch = async () =>
    new Response(JSON.stringify({ message: 'Key not found' }), { status: 401 });

  const prevFrom = process.env.MAIL_FROM;
  process.env.MAIL_FROM = '"OxySend" <brevo@example.com>';
  try {
    const res1 = await sendEmail(
      {
        to: ['alice@company.io'],
        subject: 'Expired key test',
        message: 'Still delivered',
        files: [{ originalname: 'doc.txt', size: 3, buffer: Buffer.from('abc') }],
      },
      {
        preferBrevoApi: true,
        brevoApiKey: 'expired-key',
        fetchImpl: expiredApiFetch,
        gmailUser: 'oxysend.backup@gmail.com',
        gmailAppPass: 'abcd efgh ijkl mnop',
        gmailTransporter: fakeGmailTransporter,
      }
    );

    assert.equal(res1.mode, 'gmail');
    assert.equal(res1.messageId, '<gmail-ok@gmail.com>');
    assert.equal(sentViaGmail.length, 1);
    assert.equal(sentViaGmail[0].from, '"OxySend" <oxysend.backup@gmail.com>');
    assert.equal(sentViaGmail[0].attachments.length, 1);

    // 2. Brevo API returns 400 (bad recipient) -> must NOT fall back to Gmail
    const bad400Fetch = async () =>
      new Response(JSON.stringify({ message: 'Invalid recipient' }), { status: 400 });

    await assert.rejects(
      () =>
        sendEmail(
          {
            to: ['bad@example.com'],
            subject: 'Bad request',
            message: 'Nope',
            files: [{ originalname: 'doc.txt', size: 3, buffer: Buffer.from('abc') }],
          },
          {
            preferBrevoApi: true,
            brevoApiKey: 'active-key',
            fetchImpl: bad400Fetch,
            gmailUser: 'oxysend.backup@gmail.com',
            gmailAppPass: 'abcdefghijklmnop',
            gmailTransporter: fakeGmailTransporter,
          }
        ),
      (err) => err.code === 'BREVO_API_ERROR' && err.statusCode === 400
    );
    assert.equal(sentViaGmail.length, 1);

    // 3. SMTP blocked (ECONNREFUSED) -> Brevo API 429 rate limit -> falls back to Gmail
    const blockedSmtp = {
      async sendMail() {
        const err = new Error('connect ECONNREFUSED');
        err.code = 'ECONNREFUSED';
        throw err;
      },
    };
    const rateLimitedApiFetch = async () =>
      new Response(JSON.stringify({ message: 'Too many requests' }), { status: 429 });

    const res3 = await sendEmail(
      {
        to: ['bob@dept.edu'],
        subject: 'Chain test',
        message: 'Triple fallback',
        files: [{ originalname: 'link.bin', size: 100, buffer: Buffer.from('x') }],
        downloadUrl: 'https://oxysend.example/d/token123',
      },
      {
        transporter: blockedSmtp,
        mode: 'smtp',
        brevoApiKey: 'key',
        fetchImpl: rateLimitedApiFetch,
        gmailUser: 'oxysend.backup@gmail.com',
        gmailAppPass: 'abcdefghijklmnop',
        gmailTransporter: fakeGmailTransporter,
      }
    );

    assert.equal(res3.mode, 'gmail');
    assert.equal(sentViaGmail.length, 2);
    assert.equal(sentViaGmail[1].attachments, undefined);
  } finally {
    if (prevFrom === undefined) delete process.env.MAIL_FROM;
    else process.env.MAIL_FROM = prevFrom;
  }

  // 4. getDeliveryMode() returns 'gmail' when only GMAIL_* env vars are set
  const envBackup = {
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS,
    BREVO_API_KEY: process.env.BREVO_API_KEY,
    MAIL_TRANSPORT: process.env.MAIL_TRANSPORT,
    GMAIL_USER: process.env.GMAIL_USER,
    GMAIL_APP_PASS: process.env.GMAIL_APP_PASS,
  };
  try {
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    delete process.env.BREVO_API_KEY;
    delete process.env.MAIL_TRANSPORT;
    process.env.GMAIL_USER = 'oxysend.backup@gmail.com';
    process.env.GMAIL_APP_PASS = 'abcd efgh ijkl mnop';
    assert.equal(getDeliveryMode(), 'gmail');
  } finally {
    for (const [key, val] of Object.entries(envBackup)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
});

test('Backblaze B2 config normalization, region inference, and STORAGE_DRIVER=b2', async () => {
  const b2Cfg = resolveS3Config({
    endpoint: 's3.us-west-004.backblazeb2.com/',
    bucket: 'oxysend-b2',
    accessKeyId: 'b2-key',
    secretAccessKey: 'b2-secret',
  });
  assert.equal(b2Cfg.driver, 'b2');
  assert.equal(b2Cfg.endpoint, 'https://s3.us-west-004.backblazeb2.com');
  assert.equal(b2Cfg.region, 'us-west-004');
  assert.equal(b2Cfg.forcePathStyle, true);

  const envBackup = {
    B2_ENDPOINT: process.env.B2_ENDPOINT,
    B2_BUCKET: process.env.B2_BUCKET,
    B2_KEY_ID: process.env.B2_KEY_ID,
    B2_APPLICATION_KEY: process.env.B2_APPLICATION_KEY,
  };
  try {
    process.env.B2_ENDPOINT = 's3.eu-central-003.backblazeb2.com';
    process.env.B2_BUCKET = 'eu-bucket';
    process.env.B2_KEY_ID = 'key-id';
    process.env.B2_APPLICATION_KEY = 'app-key';
    const fromEnv = resolveS3Config();
    assert.equal(fromEnv.driver, 'b2');
    assert.equal(fromEnv.region, 'eu-central-003');
    assert.equal(fromEnv.bucket, 'eu-bucket');
  } finally {
    for (const [key, val] of Object.entries(envBackup)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }

  const mockB2 = createMockR2Store();
  const ctx = await startTestServer({
    storageDriver: 'b2',
    r2: {
      endpoint: 's3.us-west-004.backblazeb2.com',
      bucket: 'oxysend-b2',
      accessKeyId: 'key',
      secretAccessKey: 'secret',
      s3Client: mockB2.s3Client,
      uploadFn: mockB2.uploadFn,
      getSignedUrlFn: mockB2.getSignedUrlFn,
    },
  });

  try {
    const cfg = await (await fetch(`${ctx.baseUrl}/api/config`)).json();
    assert.equal(cfg.storageDriver, 'b2');
    const health = await (await fetch(`${ctx.baseUrl}/api/health`)).json();
    assert.equal(health.storageDriver, 'b2');
  } finally {
    await ctx.close();
  }
});

test('B2/R2 Class C minimization: /api/health makes 0 ListObjects calls, deletes skip ListObjects, and cap errors fail gracefully', async () => {
  const mockB2 = createMockR2Store();
  let listCalls = 0;
  let throwListError = false;

  const countingS3Client = {
    async send(command) {
      if (command.constructor.name === 'ListObjectsV2Command') {
        listCalls += 1;
        if (throwListError) {
          const err = new Error('Daily Class C transaction cap exceeded');
          err.name = 'AccessDenied';
          throw err;
        }
      }
      return mockB2.s3Client.send(command);
    },
  };

  const ctx = await startTestServer({
    storageDriver: 'b2',
    r2: {
      endpoint: 's3.eu-central-003.backblazeb2.com',
      bucket: 'oxysend-b2',
      accessKeyId: 'key',
      secretAccessKey: 'secret',
      s3Client: countingS3Client,
      uploadFn: mockB2.uploadFn,
      getSignedUrlFn: mockB2.getSignedUrlFn,
      usageCacheTtlMs: 60_000,
    },
    sendEmail: async () => ({ messageId: 'ok', mode: 'brevo-api', previewUrl: null }),
  });

  try {
    // 1. Repeated /api/health checks must make ZERO ListObjectsV2 calls
    for (let i = 0; i < 5; i += 1) {
      const res = await fetch(`${ctx.baseUrl}/api/health`);
      assert.equal(res.status, 200);
    }
    assert.equal(listCalls, 0);

    // 2. Uploading 3 files sequentially only runs ListObjectsV2 once (2 calls: staged/ + batches/) due to 60s cache
    const uploadedIds = [];
    for (let i = 0; i < 3; i += 1) {
      const f = new FormData();
      f.append('file', new Blob(['hello'], { type: 'text/plain' }), `f${i}.txt`);
      const up = await (await fetch(`${ctx.baseUrl}/api/uploads`, { method: 'POST', body: f })).json();
      assert.equal(up.ok, true);
      uploadedIds.push(up.id);
    }
    assert.equal(listCalls, 2);

    // 3. Deleting staged file & sending batch must make ZERO additional ListObjectsV2 calls
    await fetch(`${ctx.baseUrl}/api/uploads/${uploadedIds[0]}`, { method: 'DELETE' });
    await fetch(`${ctx.baseUrl}/api/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: 'a@company.io', uploadIds: uploadedIds.slice(1) }),
    });
    assert.equal(listCalls, 2);

    // 4. Even when B2 rejects ListObjectsV2 (Class C cap reached), /api/health still returns 200 and uploads work
    throwListError = true;
    const healthRes = await fetch(`${ctx.baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);

    await ctx.storage.cleanupExpiredBatches();
    const fExtra = new FormData();
    fExtra.append('file', new Blob(['extra'], { type: 'text/plain' }), 'extra.txt');
    const upExtra = await fetch(`${ctx.baseUrl}/api/uploads`, { method: 'POST', body: fExtra });
    assert.equal(upExtra.status, 200);
  } finally {
    await ctx.close();
  }
});
