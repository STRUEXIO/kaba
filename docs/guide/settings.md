# Configuration reference

[KaBa handbook](README.md) · [Deutsch](settings.de.md)

Edit .env beside Compose or use Portainer stack variables. Recreate affected services after changes. Keep secret values out of Git and support requests. A blank entry can mean automatic selection or an inactive integration. Compare with the [example](../../.env.example).

| Variable | Default | Purpose |
|---|---|---|
| `KABA_URL` | http://localhost:8080 | Exact browser origin including scheme and external port |
| `KABA_SECRET` | — | Persistent application secret. Never regenerate on upgrade |
| `DB_PASSWORD` | — | Required when initializing PostgreSQL. Changing this alone does not reset an existing password |
| `KABA_IMAGE` | — | Optional image override. Leave unset to follow Compose |
| `KABA_PORT` | 8080 | Loopback host port mapped to 3000 |
| `TZ` | Europe/Berlin | Time zone for scheduled tasks and backup |
| `DB_DATABASE` | kaba | PostgreSQL database name |
| `DB_USERNAME` | kaba | PostgreSQL role |
| `KABA_INSTANCE_NAME` | KaBa | Initial display name |
| `KABA_SIGNUP` | invite | Initial invite or open registration mode |
| `KABA_SETUP_KEY` | — | Initial setup code. Empty generates one in the log |
| `KABA_ADMIN_EMAIL` | — | Restrict the first administrator address |
| `KABA_TRUSTED_ORIGINS` | — | Extra trusted origins separated by commas |
| `KABA_PLAN_KEY` | — | Optional permanent 64-character hex key. Otherwise derived from KABA_SECRET |
| `KABA_PLAN_GOOGLE_CLIENT_ID` | — | Default Google OAuth client ID |
| `KABA_PLAN_GOOGLE_CLIENT_SECRET` | — | Google client secret |
| `KABA_PLAN_MICROSOFT_CLIENT_ID` | — | Default Microsoft OAuth client ID |
| `KABA_PLAN_MICROSOFT_CLIENT_SECRET` | — | Microsoft client secret |
| `KABA_PLAN_ALLOW_HOSTS` | — | Explicit internal HTTPS calendar hosts only |
| `SMTP_HOST` | — | Outgoing mail server |
| `SMTP_PORT` | 587 | Submission port |
| `SMTP_SECURITY` | — | Automatic TLS on 465, otherwise STARTTLS when blank |
| `SMTP_USER` | — | Mail account |
| `SMTP_PASSWORD` | — | Mail account credential |
| `SMTP_FROM` | — | Authorized sender address |
| `SMTP_FROM_NAME` | — | Sender display name |
| `SMTP_REPLY_TO` | — | Optional reply address |
| `SMTP_ALLOW_SELF_SIGNED` | false | Keep false for certificate validation |
| `KABA_MAX_UPLOAD_MB` | 50 | Upload limit in MB |
| `KABA_CHROMIUM_PATH` | /usr/bin/chromium | Browser executable for PDF reports |
| `KABA_PDF_WORKERS` | 2 | Concurrent PDF jobs, 1–4 |
| `KABA_OFFICE` | /usr/bin/soffice | Converter path. Use aus to disable |
| `KABA_OFFICE_WORKERS` | 1 | Concurrent conversions |
| `KABA_OFFICE_MAX_MB` | 50 | Office preview size limit in MB |
| `KABA_OFFICE_TIMEOUT` | 90 | Conversion timeout in seconds |
| `KABA_HEIF_CONVERT` | heif-convert | HEIF conversion tool |
| `KABA_FORM_SUBMITS_PER_10MIN` | 10 | Submission limit per ten minutes |
| `KABA_FORM_SESSIONS_PER_10MIN` | 60 | Form session limit per ten minutes |
| `KABA_FORM_UPLOADS_PER_10MIN` | 60 | Form upload limit per ten minutes |
| `KABA_FORM_DAILY_DEFAULT` | 1000 | Default daily form limit |
| `COMPOSE_PROFILES` | — | Set virenscan for bundled scanner |
| `KABA_CLAMAV` | — | Scanner host and port |
| `BACKUP_TIME` | 02:30 | Daily local time HH:MM |
| `BACKUP_KEEP_DAYS` | 14 | Local retention in days |
| `KABA_WEBHOOKS_ALLOW_PRIVATE` | false | Keep internal webhook targets blocked by default |

## Direct server only

Outside Compose use DATABASE_URL or DB_HOST and DB_PORT with the database credentials. KABA_PORT then controls the listener. KABA_DATA_DIR, KABA_PUBLIC_DIR and KABA_BACKUP_DIR select storage, frontend and backup paths. The image supplies KABA_VERSION and NODE_ENV. Use KABA_SECRET instead of the legacy BETTER_AUTH_SECRET.

---

[Backup, recovery and troubleshooting](operations.md) · [KaBa handbook](README.md)
