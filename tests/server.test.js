const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createApp } = require('../server');
const { isValidEmail, escapeHtml, buildEmailContent } = require('../src/mailer');

function startTestServer(options = {}) {
  const app = createApp({ rateLimitMax: 100, ...options });
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${port}`,
      });
    });
  });
}

test('isValidEmail accepts normal addresses and rejects invalid or header-injected ones', () => {
  assert.equal(isValidEmail('alice@example.com'), true);
  assert.equal(isValidEmail('  bob+work@sub.domain.co.uk  '), true);
  assert.equal(isValidEmail('not-an-email'), false);
  assert.equal(isValidEmail('bad@example.com\nBcc:evil@example.com'), false);
  assert.equal(isValidEmail(''), false);
});

test('buildEmailContent escapes HTML in message and filenames', () => {
  const content = buildEmailContent({
    subject: 'Test\r\nHeader',
    message: '<script>alert(1)</script>',
    files: [{ originalname: '<b>doc</b>.txt', size: 512 }],
  });

  assert.equal(content.subject, 'Test Header');
  assert.ok(!content.html.includes('<script>'));
  assert.ok(content.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(content.html.includes('&lt;b&gt;doc&lt;/b&gt;.txt'));
  assert.equal(escapeHtml('a&b"c'), 'a&amp;b&quot;c');
});

test('GET /api/config returns limits and mode', async () => {
  const { server, baseUrl } = await startTestServer({ maxTotalMb: 15 });
  try {
    const res = await fetch(`${baseUrl}/api/config`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.maxTotalMb, 15);
    assert.equal(body.maxFiles, 10);
  } finally {
    server.close();
  }
});

test('POST /api/send validates recipient email and requires at least one file', async () => {
  const { server, baseUrl } = await startTestServer({
    sendEmail: async () => ({ messageId: 'test-id', mode: 'smtp', previewUrl: null }),
  });

  try {
    const badEmailForm = new FormData();
    badEmailForm.append('to', 'invalid-email');
    badEmailForm.append('files', new Blob(['hello'], { type: 'text/plain' }), 'hello.txt');

    const badEmailRes = await fetch(`${baseUrl}/api/send`, {
      method: 'POST',
      body: badEmailForm,
    });
    assert.equal(badEmailRes.status, 400);

    const noFileForm = new FormData();
    noFileForm.append('to', 'friend@example.com');

    const noFileRes = await fetch(`${baseUrl}/api/send`, {
      method: 'POST',
      body: noFileForm,
    });
    assert.equal(noFileRes.status, 400);
  } finally {
    server.close();
  }
});

test('POST /api/send forwards files, subject, and message to emailSender', async () => {
  let captured = null;
  const { server, baseUrl } = await startTestServer({
    sendEmail: async (payload) => {
      captured = payload;
      return {
        messageId: '<mock-123@oxysend>',
        mode: 'preview',
        previewUrl: 'https://ethereal.email/message/mock-123',
      };
    },
  });

  try {
    const form = new FormData();
    form.append('to', 'friend@example.com');
    form.append('subject', 'Design specs');
    form.append('message', 'Here are the updated notes.');
    form.append('files', new Blob(['file one content'], { type: 'text/plain' }), 'notes.txt');
    form.append('files', new Blob(['file two'], { type: 'text/plain' }), 'summary.txt');

    const res = await fetch(`${baseUrl}/api/send`, {
      method: 'POST',
      body: form,
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.to, 'friend@example.com');
    assert.equal(body.fileCount, 2);
    assert.equal(body.previewUrl, 'https://ethereal.email/message/mock-123');

    assert.equal(captured.to, 'friend@example.com');
    assert.equal(captured.subject, 'Design specs');
    assert.equal(captured.message, 'Here are the updated notes.');
    assert.equal(captured.files.length, 2);
    assert.equal(captured.files[0].originalname, 'notes.txt');
    assert.equal(captured.files[1].originalname, 'summary.txt');
  } finally {
    server.close();
  }
});

test('POST /api/send rejects combined files exceeding maxTotalMb', async () => {
  const { server, baseUrl } = await startTestServer({
    maxTotalMb: 0.001, // 1048 bytes
    sendEmail: async () => ({ messageId: 'id', mode: 'smtp', previewUrl: null }),
  });

  try {
    const form = new FormData();
    form.append('to', 'friend@example.com');
    form.append('files', new Blob(['x'.repeat(700)], { type: 'text/plain' }), 'part1.txt');
    form.append('files', new Blob(['y'.repeat(700)], { type: 'text/plain' }), 'part2.txt');

    const res = await fetch(`${baseUrl}/api/send`, {
      method: 'POST',
      body: form,
    });
    assert.equal(res.status, 413);
  } finally {
    server.close();
  }
});
