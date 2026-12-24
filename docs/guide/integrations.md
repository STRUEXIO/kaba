# Accounts, email, calendars and API

[KaBa handbook](README.md) · [Deutsch](integrations.de.md)

## Access and email

Keep KABA_SIGNUP=invite for a closed team. In administration check the stored registration policy and instance name. Set the logo and appearance, then review the sign-in page in a second browser. Users can adjust navigation, appearance and notification preferences in their profiles.

Configure SMTP in administration or set defaults below. Add SMTP_USER and SMTP_PASSWORD privately. A saved configuration takes precedence. Send a test invitation and confirm that the link uses KABA_URL. Check sender authorization and TLS if delivery fails.

```dotenv
SMTP_HOST=smtp.example.org
SMTP_PORT=587
SMTP_SECURITY=starttls
SMTP_FROM=boards@example.org
SMTP_FROM_NAME=KaBa
```

For OpenID Connect create a provider in administration. Copy its displayed callback into the identity provider, enter issuer, client ID and secret, then test with a separate user. Link an existing account explicitly in its security settings. Add a passkey on a trusted device over HTTPS and test it before changing existing sign-in methods. Retain an independent administrator login.

## Two calendar directions

**KaBa → calendar** — In the profile choose **Kalender abonnieren** or use a board subscription. Add the private iCal URL as a subscription in your calendar client. Treat it as a password. Refresh timing depends on the client.

**Calendar → Tagesplanung** — Open **Tagesplanung → Kalender**. Use an ICS subscription for read-only access or connect CalDAV over HTTPS. For Google or Microsoft register the exact redirect shown below using your host. Enter personal client credentials per connection or use the KABA_PLAN_* provider defaults. Authorize, select calendars and verify an existing appointment.

`https://boards.example.org/api/me/planning/oauth/callback`

## REST API

Create a read token under **Profil → API-Zugriff**. Run the Bash example locally. Replace the host and use a test board. The token grants access within its owner's permissions. Revoke it after testing.

```bash
KABA=https://boards.example.org
read -rsp 'Token: ' TOKEN
echo
curl -fsS -H "Authorization: Bearer $TOKEN" "$KABA/api/boards"
curl -fsS -H "Authorization: Bearer $TOKEN" "$KABA/api/me/cards"
unset TOKEN
```

To create a card use a dedicated write token and POST to `/api/boards/{boardId}/cards` with Content-Type application/json and the body below. Replace COLUMN_ID with an ID from GET /api/boards/{boardId}. Read the card before updating it. Supply expectedVersion and, when replacing the description, expectedDescriptionRev. On conflict reload and reconcile edits.

```json
{"columnId":"COLUMN_ID","title":"Review bakery photos"}
```

## Webhooks

In the board menu select **Webhooks**, choose events and register an HTTPS receiver. Store the signing secret privately. Verify X-KaBa-Signature against sha256= followed by the HMAC-SHA256 hex digest of X-KaBa-Timestamp, a period and the original request body. Use a constant-time comparison. Reject stale timestamps and deduplicate X-KaBa-Delivery before acting on X-KaBa-Event.

## Notifications and mobile access

In your profile select email or push for each event. Set quiet hours, allow browser notifications for this site and test an assignment from a second account outside quiet hours. If the event reaches the inbox only, check the selected channel, device permissions and SMTP delivery history.

The Docker image serves the web application and API. The native client is a separate build from [apps/mobile](../../apps/mobile/package.json). If you have that build, add the HTTPS address of your instance. For browser sign-in verify the host and confirm **App verbinden**. Open a board, check **Mein Tag** and confirm the active connection before editing. When switching between servers, return to the original connection to synchronize pending edits before removing it.

---

[Forms, rules and imports](intake.md) · [Backup, recovery and troubleshooting](operations.md)
