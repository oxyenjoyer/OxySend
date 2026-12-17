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
4. Create `.env` and fill in:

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

When deploying publicly, set `BASE_URL=https://your-public-url` (and `TRUST_PROXY=true` if behind a reverse proxy like Render, Railway, or Nginx). If your cloud host blocks outbound SMTP port `587`, add `BREVO_API_KEY` (a Brevo v3 API key from **SMTP & API -> API Keys**) and OxySend will automatically use or fall back to Brevo's HTTPS API. You can also set `GMAIL_USER` and `GMAIL_APP_PASS` (a 16-character Google App Password) as an automatic fallback if Brevo's API key ever expires after 90 days of inactivity. Health monitoring is available at `GET /api/health`, and a production `Dockerfile` is included.

## Public deployment & Cloudflare R2 storage

By default, files are stored in the local `storage/` folder (`STORAGE_DRIVER=local`). For public cloud deployments where the server has no persistent disk, configure **Cloudflare R2** (10 GB free, $0 egress):

1. Create a bucket in **Cloudflare Dashboard -> R2 Object Storage** (e.g., `oxysend-files`).
2. *(Recommended)* Under **Bucket Settings -> Object lifecycle rules**, add a rule to delete objects after **1 day** as a safety net.
3. Under **R2 -> Manage R2 API Tokens**, create an **Object Read & Write** token scoped to your bucket and copy the **Account ID**, **Access Key ID**, and **Secret Access Key**.
4. Set these environment variables on your host:

```env
STORAGE_DRIVER=r2
R2_ACCOUNT_ID=your-cloudflare-account-id
R2_ACCESS_KEY_ID=your-r2-access-key-id
R2_SECRET_ACCESS_KEY=your-r2-secret-access-key
R2_BUCKET=oxysend-files
```

When `R2_*` credentials are set, OxySend streams uploads straight into R2, removes temporary local buffers immediately, serves individual downloads via 5-minute presigned R2 URLs, and streams multi-file `.zip` downloads from R2.

## Tests

```bash
npm test
```
