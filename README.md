```text
                                                                    ___  
                                                                   (   ) 
  .--.    ___  ___   ___  ___      .--.      .--.    ___ .-.     .-.| |  
 /    \  (   )(   ) (   )(   )   /  _  \    /    \  (   )   \   /   \ |  
|  .-. ;  | |  | |   | |  | |   . .' `. ;  |  .-. ;  |  .-. .  |  .-. |  
| |  | |   \ `' /    | |  | |   | '   | |  |  | | |  | |  | |  | |  | |  
| |  | |   / ,. \    | '  | |   _\_`.(___) |  |/  |  | |  | |  | |  | |  
| |  | |  ' .  ; .   '  `-' |  (   ). '.   |  ' _.'  | |  | |  | |  | |  
| '  | |  | |  | |    `.__. |   | |  `\ |  |  .'.-.  | |  | |  | '  | |  
'  `-' /  | |  | |    ___ | |   ; '._,' '  '  `-' /  | |  | |  ' `-'  /  
 `.__.'  (___)(___)  (   )' |    '.___.'    `.__.'  (___)(___)  `.__,'   
                      ; `-' '                                            
                       .__.'                                             
```
![Node.js](https://img.shields.io/badge/Node.js-24-000000?style=flat&logo=nodedotjs&logoColor=white)
![Auth](https://img.shields.io/badge/Login-Not%20Required-ffffff?style=flat)
![Storage](https://img.shields.io/badge/Storage-B2%20%7C%20R2%20%7C%20Local-000000?style=flat)

**Live site:** [https://oxysend.onrender.com](https://oxysend.onrender.com)  
**Repository:** [https://github.com/oxyenjoyer/OxySend](https://github.com/oxyenjoyer/OxySend)

Send files to any email address with zero login required.



## Overview

OxySend opens straight to three fields:

1. **Recipient email(s)** — multi-recipient chip input supporting any domain and multi-level subdomains (up to 10 recipients per send).
2. **Title & message** — optional subject and note.
3. **Files to send** — drag-and-drop or browse up to 20 files (`500 MB` total) with immediate per-file upload progress bars so clicking **Send email** dispatches right away.


<br>

## How Delivery Works

### Hybrid Attachment & Link Routing
- **Up to `15 MB` total (safe extensions):** Sent directly as email attachments and temporary files are removed immediately.
- **Over `15 MB` (up to `500 MB`) or blocked script/executable extensions:** Stored temporarily with a **24-hour** expiration and delivered as a `/d/<token>` download link (with individual file downloads and streaming **Download all (.zip)** for multi-file batches).

### Mail Fallback Chain
OxySend supports three delivery transports in `src/mailer.js`:
1. **Brevo HTTPS v3 API** (`BREVO_API_KEY`) — bypasses hosts that block outbound SMTP port `587`.
2. **Brevo / Custom SMTP** (`SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`) — falls back to Brevo API on network/port blocks.
3. **Gmail SMTP Fallback** (`GMAIL_USER`, `GMAIL_APP_PASS`) — automatically catches Brevo API errors (`401`/`403`, `429`, `5xx`, or timeouts).
4. **Ethereal Test Preview** — enabled automatically when no mail credentials are configured.

<br>

## Getting Started (Local)

1. **Clone the repository:**
   ```bash
   git clone https://github.com/oxyenjoyer/OxySend.git
   cd OxySend
   ```

2. **Install dependencies:**
   ```bash
   npm install
   ```

3. **Create a `.env` file** in the project root (optional if you just want to test in Ethereal preview mode with local storage):
   ```env
   PORT=3000
   BASE_URL=
   TRUST_PROXY=false

   # Mail transport (leave blank for local Ethereal preview mode)
   SMTP_HOST=
   SMTP_PORT=587
   SMTP_SECURE=false
   SMTP_USER=
   SMTP_PASS=

   BREVO_API_KEY=
   MAIL_TRANSPORT=

   GMAIL_USER=
   GMAIL_APP_PASS=

   MAIL_FROM="OxySend <you@example.com>"

   # Storage: 'local' (default), 'b2', 'r2', or 's3'
   STORAGE_DRIVER=local

   B2_ENDPOINT=
   B2_BUCKET=
   B2_KEY_ID=
   B2_APPLICATION_KEY=
   B2_REGION=

   R2_ACCOUNT_ID=
   R2_ACCESS_KEY_ID=
   R2_SECRET_ACCESS_KEY=
   R2_BUCKET=

   # Limits & safety guards
   MAX_TOTAL_MB=500
   DIRECT_ATTACH_MB=15
   LINK_TTL_HOURS=24
   DAILY_EMAIL_LIMIT=250
   MAX_STORAGE_MB=4096
   ```

4. **Start the server:**
   ```bash
   npm start
   ```
   Open `http://localhost:3000` in your browser. For auto-reload during development, use `npm run dev`.

### Optional: Run with Docker
```bash
docker build -t oxysend .
docker run -p 3000:3000 --env-file .env oxysend
```

<br>

## Tests & Safety Guards

Run the automated test suite (`node --test`):
```bash
npm test
```

Built-in protections in `server.js`, `src/quota.js`, and `src/storage.js`:
- Persistent UTC daily recipient limit (`DAILY_EMAIL_LIMIT`, default `250`)
- Total bucket/disk storage ceiling (`MAX_STORAGE_MB`, default `4096 MB`)
- Per-IP rate limiting on uploads and sends (`TRUST_PROXY=true` supported behind reverse proxies)
- Immediate temp-file cleanup on aborted uploads and retry preservation on transient mail errors
- Path-traversal filename sanitization and CRLF email header-injection rejection
- Lightweight `GET /api/ping` keep-alive endpoint (`0` cloud storage API calls) and `GET /api/health` status check
