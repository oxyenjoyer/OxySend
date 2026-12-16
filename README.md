# OxySend

Send files to any email address with zero login or signup. Open the page, enter the recipient email, write a title/message, attach files, and send.

## Quick start

```bash
npm install
npm start
```

Open `http://localhost:3000` in your browser.

## Email delivery configuration

Out of the box, if no SMTP credentials are set, OxySend runs in **test preview mode** using [Ethereal](https://ethereal.email) and gives you a preview link for every email sent.

To deliver real emails to any inbox, copy `.env.example` to `.env` and fill in your SMTP provider details (Gmail App Password, Brevo, Resend SMTP, Mailgun, etc.):

```env
PORT=3000
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=you@gmail.com
SMTP_PASS=your-app-password
MAIL_FROM="OxySend <you@gmail.com>"
MAX_TOTAL_MB=20
```

## Tests

```bash
npm test
```
