# OxySend

Send files to one or more email addresses with zero login required. Open the page, enter recipients, add a title/message, drop files (up to 500 MB), and send.

## How delivery works

- **Files up to 15 MB total (safe extensions):** Sent directly as email attachments and temporary uploads are deleted immediately.
- **Files over 15 MB (up to 500 MB) or script/executable extensions:** Stored temporarily for 24 hours and delivered as a download link (`/d/<token>`). Expired batches are automatically deleted.
- **Multiple recipients:** Enter comma/space-separated addresses across any domain or subdomain (e.g. `alex@company.io, team@mail.dept.edu`).

## Quick start

```bash
npm install
npm start
```

Open `http://localhost:3000` in your browser. Without `.env` SMTP settings, OxySend runs in **test preview mode** using Ethereal and provides a preview link for every email sent.

## Connecting Brevo for real email delivery

1. Create a free account at [Brevo](https://www.brevo.com).
2. Verify your sender email under **Senders, Domains & IPs -> Senders**.
3. Go to **SMTP & API -> SMTP** and copy your SMTP login (`SMTP_USER`) and SMTP key (`SMTP_PASS`).
4. Copy `.env.example` to `.env` and fill in:

```env
PORT=3000
SMTP_HOST=smtp-relay.brevo.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=your-brevo-smtp-login
SMTP_PASS=your-brevo-smtp-key
MAIL_FROM="OxySend <your-verified-sender@example.com>"
MAX_TOTAL_MB=500
DIRECT_ATTACH_MB=15
LINK_TTL_HOURS=24
DAILY_EMAIL_LIMIT=250
MAX_STORAGE_MB=4096
```

When deploying publicly, set `BASE_URL=https://your-public-url` (and `TRUST_PROXY=true` if behind a reverse proxy like Render, Railway, or Nginx). If your cloud host blocks outbound SMTP port `587`, add `BREVO_API_KEY` (a Brevo v3 API key from **SMTP & API -> API Keys**) and OxySend will automatically use or fall back to Brevo's HTTPS API. Health monitoring is available at `GET /api/health`, and a production `Dockerfile` is included.

## Before deploying publicly (Storage reminder)

Right now [`src/storage.js`](src/storage.js) writes temporary and 24-hour batch files to the local `storage/` folder. Before going public:
- Either deploy on a host with a **persistent disk/volume** (not an ephemeral free dyno/serverless function), **or**
- Update [`src/storage.js`](src/storage.js) to use **Cloudflare R2 / S3** with a 24-hour lifecycle expiry rule so your app server stores 0 bytes on disk.

## Tests

```bash
npm test
```
