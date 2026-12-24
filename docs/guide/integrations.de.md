# Konten, E-Mail, Kalender und API

[KaBa-Handbuch](README.de.md) · [English](integrations.md)

## Zugriff und E-Mail

Belasse KABA_SIGNUP=invite für ein geschlossenes Team. Prüfe in der Verwaltung die gespeicherte Registrierung und den Instanznamen. Passe Logo und Erscheinungsbild an und kontrolliere die Anmeldung in einem zweiten Browser. Nutzer können Navigation, Darstellung und Benachrichtigungen im Profil anpassen.

Konfiguriere SMTP in der Verwaltung oder hinterlege folgende Vorgaben. Ergänze SMTP_USER und SMTP_PASSWORD vertraulich. Gespeicherte Einstellungen haben Vorrang. Versende eine Testeinladung und prüfe, ob der Link KABA_URL verwendet. Prüfe Absenderberechtigung und TLS bei Zustellproblemen.

```dotenv
SMTP_HOST=smtp.example.org
SMTP_PORT=587
SMTP_SECURITY=starttls
SMTP_FROM=boards@example.org
SMTP_FROM_NAME=KaBa
```

Lege für OpenID Connect in der Verwaltung einen Anbieter an. Übernimm dessen angezeigte Rücksprungadresse beim Anbieter, trage Issuer, Client-ID und Secret ein und teste mit einem separaten Nutzer. Verknüpfe bestehende Konten ausdrücklich in den Sicherheitseinstellungen. Ergänze auf einem vertrauten Gerät über HTTPS einen Passkey und teste ihn vor Änderungen bestehender Anmeldewege. Behalte einen unabhängigen Administratorzugang.

## Zwei Kalenderrichtungen

**KaBa → Kalender** – Wähle im Profil **Kalender abonnieren** oder ein Board-Abo. Füge die private iCal-Adresse als Abonnement im Kalenderprogramm hinzu. Behandle sie wie ein Passwort. Der Client bestimmt das Aktualisierungsintervall.

**Kalender → Tagesplanung** – Öffne **Tagesplanung → Kalender**. Nutze ein ICS-Abo für Lesezugriff oder verbinde CalDAV per HTTPS. Registriere für Google oder Microsoft die folgende Rücksprungadresse mit deinem Host. Trage persönliche Client-Daten je Verbindung ein oder nutze die Anbietervorgaben unter KABA_PLAN_*. Autorisiere den Zugriff, wähle Kalender und kontrolliere einen bekannten Termin.

`https://boards.example.org/api/me/planning/oauth/callback`

## REST-API

Erzeuge unter **Profil → API-Zugriff** einen Lesetoken. Führe das Bash-Beispiel lokal aus. Ersetze den Host und nutze ein Testboard. Der Token wirkt innerhalb der Rechte seines Besitzers. Widerrufe ihn nach dem Test.

```bash
KABA=https://boards.example.org
read -rsp 'Token: ' TOKEN
echo
curl -fsS -H "Authorization: Bearer $TOKEN" "$KABA/api/boards"
curl -fsS -H "Authorization: Bearer $TOKEN" "$KABA/api/me/cards"
unset TOKEN
```

Nutze zum Anlegen einen eigenen Schreibtoken und POST an `/api/boards/{boardId}/cards` mit Content-Type application/json und folgendem Inhalt. Ersetze COLUMN_ID durch eine ID aus GET /api/boards/{boardId}. Lies die Karte vor Änderungen erneut. Übergib expectedVersion und beim Ersetzen der Beschreibung zusätzlich expectedDescriptionRev. Lade bei Konflikten neu und gleiche Änderungen ab.

```json
{"columnId":"COLUMN_ID","title":"Review bakery photos"}
```

## Webhooks

Wähle im Board-Menü **Webhooks**, Ereignisse und einen HTTPS-Empfänger. Verwahre das Signaturgeheimnis vertraulich. Prüfe X-KaBa-Signature gegen sha256= gefolgt vom HMAC-SHA256-Hexwert über X-KaBa-Timestamp, einen Punkt und den unveränderten Anfrageinhalt. Vergleiche in konstanter Zeit. Weise veraltete Zeitstempel ab und vermeide über X-KaBa-Delivery doppelte Verarbeitung von X-KaBa-Event.

## Benachrichtigungen und mobiler Zugriff

Wähle im Profil für jedes Ereignis E-Mail oder Push. Stelle die Ruhezeiten ein, erlaube Browserbenachrichtigungen für die Seite und teste außerhalb der Ruhezeiten eine Zuweisung über ein Zweitkonto. Kommt das Ereignis nur im Posteingang an, prüfe Kanal, Geräteberechtigung und SMTP-Versandverlauf.

Das Docker-Image liefert Webanwendung und API. Der native Client wird separat aus [apps/mobile](../../apps/mobile/package.json) gebaut. Falls du diese App hast, füge die HTTPS-Adresse deiner Instanz hinzu. Prüfe bei der Browseranmeldung den Host und bestätige **App verbinden**. Öffne ein Board, prüfe **Mein Tag** und kontrolliere vor Änderungen die aktive Verbindung. Wechsle bei mehreren Servern zur ursprünglichen Verbindung zurück und synchronisiere ausstehende Änderungen, bevor du sie entfernst.

---

[Formulare, Regeln und Import](intake.de.md) · [Sicherung, Wiederherstellung und Fehlersuche](operations.de.md)
