# Konfigurationsreferenz

[KaBa-Handbuch](README.de.md) · [English](settings.md)

Bearbeite .env neben Compose oder nutze Portainer-Variablen. Erstelle betroffene Dienste nach Änderungen neu. Halte Geheimnisse aus Git und Supportanfragen heraus. Leere Felder können Automatik oder eine inaktive Integration bedeuten. Vergleiche die [Vorlage](../../.env.example).

| Variable | Vorgabe | Verwendung |
|---|---|---|
| `KABA_URL` | http://localhost:8080 | Genaue Browseradresse einschließlich Schema und externem Port |
| `KABA_SECRET` | — | Dauerhafter Anwendungsschlüssel. Beim Upgrade beibehalten |
| `DB_PASSWORD` | — | Für die Initialisierung erforderlich. Ändert allein kein bestehendes Passwort |
| `KABA_IMAGE` | — | Optionales Image. Ohne Vorgabe gilt die Compose-Version |
| `KABA_PORT` | 8080 | Lokaler Host-Port mit Ziel 3000 |
| `TZ` | Europe/Berlin | Zeitzone für geplante Aufgaben und Sicherung |
| `DB_DATABASE` | kaba | Name der Datenbank |
| `DB_USERNAME` | kaba | PostgreSQL-Rolle |
| `KABA_INSTANCE_NAME` | KaBa | Anfänglicher Anzeigename |
| `KABA_SIGNUP` | invite | Startmodus invite für Einladungen oder open für offene Registrierung |
| `KABA_SETUP_KEY` | — | Einrichtungscode. Leer erzeugt einen Schlüssel im Log |
| `KABA_ADMIN_EMAIL` | — | Adresse des ersten Administrators einschränken |
| `KABA_TRUSTED_ORIGINS` | — | Weitere vertrauenswürdige Ursprünge, kommagetrennt |
| `KABA_PLAN_KEY` | — | Optionaler dauerhafter Schlüssel mit 64 Hexzeichen. Sonst aus KABA_SECRET abgeleitet |
| `KABA_PLAN_GOOGLE_CLIENT_ID` | — | Google OAuth-Client-ID |
| `KABA_PLAN_GOOGLE_CLIENT_SECRET` | — | Geheimer Google-Clientschlüssel |
| `KABA_PLAN_MICROSOFT_CLIENT_ID` | — | Microsoft OAuth-Client-ID |
| `KABA_PLAN_MICROSOFT_CLIENT_SECRET` | — | Geheimer Microsoft-Clientschlüssel |
| `KABA_PLAN_ALLOW_HOSTS` | — | Nur ausdrücklich erlaubte interne HTTPS-Kalenderhosts |
| `SMTP_HOST` | — | Postausgangsserver |
| `SMTP_PORT` | 587 | Versandport |
| `SMTP_SECURITY` | — | Leer nutzt TLS auf 465, sonst STARTTLS |
| `SMTP_USER` | — | Versandkonto |
| `SMTP_PASSWORD` | — | Passwort des Versandkontos |
| `SMTP_FROM` | — | Zugelassene Absenderadresse |
| `SMTP_FROM_NAME` | — | Absendername |
| `SMTP_REPLY_TO` | — | Optionale Antwortadresse |
| `SMTP_ALLOW_SELF_SIGNED` | false | Für Zertifikatsprüfung false belassen |
| `KABA_MAX_UPLOAD_MB` | 50 | Uploadgrenze in MB |
| `KABA_CHROMIUM_PATH` | /usr/bin/chromium | Browserpfad für PDF-Berichte |
| `KABA_PDF_WORKERS` | 2 | Parallele PDF-Aufträge, 1–4 |
| `KABA_OFFICE` | /usr/bin/soffice | Konverterpfad. Mit aus deaktivieren |
| `KABA_OFFICE_WORKERS` | 1 | Parallele Konvertierungen |
| `KABA_OFFICE_MAX_MB` | 50 | Office-Vorschaugrenze in MB |
| `KABA_OFFICE_TIMEOUT` | 90 | Zeitlimit pro Umwandlung in Sekunden |
| `KABA_HEIF_CONVERT` | heif-convert | HEIF-Konverter |
| `KABA_FORM_SUBMITS_PER_10MIN` | 10 | Einsendungen pro zehn Minuten |
| `KABA_FORM_SESSIONS_PER_10MIN` | 60 | Formularsitzungen pro zehn Minuten |
| `KABA_FORM_UPLOADS_PER_10MIN` | 60 | Formularuploads pro zehn Minuten |
| `KABA_FORM_DAILY_DEFAULT` | 1000 | Vorgabe für Tageslimit |
| `COMPOSE_PROFILES` | — | virenscan aktiviert den enthaltenen Scanner |
| `KABA_CLAMAV` | — | Scannerhost und Port |
| `BACKUP_TIME` | 02:30 | Tägliche Ortszeit HH:MM |
| `BACKUP_KEEP_DAYS` | 14 | Lokale Aufbewahrung in Tagen |
| `KABA_WEBHOOKS_ALLOW_PRIVATE` | false | Interne Webhook-Ziele standardmäßig gesperrt lassen |

## Nur direkter Serverstart

Außerhalb von Compose verwende DATABASE_URL oder DB_HOST und DB_PORT mit den Datenbankdaten. KABA_PORT steuert dann den Serverport. KABA_DATA_DIR, KABA_PUBLIC_DIR und KABA_BACKUP_DIR wählen Speicher-, Frontend- und Sicherungspfade. Das Image setzt KABA_VERSION und NODE_ENV. Nutze KABA_SECRET anstelle des alten BETTER_AUTH_SECRET.

---

[Sicherung, Wiederherstellung und Fehlersuche](operations.de.md) · [KaBa-Handbuch](README.de.md)
