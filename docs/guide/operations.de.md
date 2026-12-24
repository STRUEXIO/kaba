# Sicherung, Wiederherstellung und Fehlersuche

[KaBa-Handbuch](README.de.md) · [English](operations.md)

## Sicherung prüfen

Der Backup-Dienst läuft beim Start und täglich um BACKUP_TIME in TZ. Er erstellt einen PostgreSQL-Dump im Custom-Format und ein separates gzip-Dateiarchiv. Lies status.json und ordne beide Pfade demselben erfolgreichen Lauf zu. BACKUP_KEEP_DAYS bestimmt die Aufbewahrung. Ein lokales Volume kann bei einem Hostausfall verloren gehen.

```sh
docker compose logs --tail=20 backup
docker compose exec -T backup cat /backups/status.json
```

Kopiere das zusammengehörige Paar in ein geschütztes Verzeichnis außerhalb des Quellbaums. Ersetze STAMP durch den tatsächlichen Zeitstempel. Übertrage beide Dateien verschlüsselt auf einen anderen Host. Sichere die genaue Konfiguration, Schlüssel und Image-Version getrennt geschützt. Die Sicherungen laufen nacheinander. Pausiere für eine konsistente Wartungskopie Schreibzugriffe vor dem Neustart von backup und warte auf ein neues erfolgreiches Paar.

```sh
umask 077
mkdir -p ../kaba-recovery
docker compose cp backup:/backups/db/kaba-STAMP.dump ../kaba-recovery/db.dump
docker compose cp backup:/backups/files/kaba-files-STAMP.tar.gz ../kaba-recovery/files.tar.gz
tar -tzf ../kaba-recovery/files.tar.gz >/dev/null
```

## Wiederherstellung auf einem separaten Testhost

Nutze einen isolierten Host, einen leeren Ordner und neue Volumes. Blockiere ausgehende E-Mails, Webhooks und Kalenderzugriffe vor dem Start mit wiederhergestellten Daten. Nutze ursprüngliche Version, Datenbankwerte und Schlüssel. Ändere Test-URL und Port. Das Beispiel setzt ein verfügbares Release-Image und den benachbarten Sicherungsordner voraus. Brich bei Fehlern ab. Führe diese Befehle niemals gegen die Produktion aus.

```sh
set -e
export COMPOSE_PROJECT_NAME=kaba_restore_test
docker compose up -d --wait postgres
docker compose exec -T postgres sh -c 'pg_restore --exit-on-error --no-owner -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < ../kaba-recovery/db.dump
docker compose run --rm -T --no-deps --user 0 --entrypoint tar app -xzf - -C /data < ../kaba-recovery/files.tar.gz
docker compose up -d app
docker compose ps
```

Teste Anmeldung, ein bekanntes Board, einen alten Anhang, einen neuen Upload und den Quellcode-Download. Dokumentiere Wiederherstellungsdauer und Datum der jüngsten wiederhergestellten Karte. Prüfe bei Dateifehlern Volume, Zeitstempelpaar und Eigentümer. Prüfe bei verschlüsselten Einstellungen die ursprünglichen Schlüssel.

## Upgrade und Rückkehr

Lies die Versionshinweise. Teste die Sicherung, notiere das bisherige Image und vergleiche neue Compose-Datei und .env.example mit deiner Konfiguration. Behalte Projektname und Schlüssel. Passe die Image-Version an oder entferne eine veraltete KABA_IMAGE-Vorgabe. Lade und starte wie unten. Aktualisiere in Portainer den vorhandenen Stack mit seinen Variablen.

```sh
docker compose config --quiet
docker compose pull
docker compose up -d
docker compose ps
```

Wiederhole die Wiederherstellungsprüfungen. Nach Datenbankmigrationen stelle vor dem Umschalten das alte Sicherungspaar mit dem alten Image isoliert wieder her. Behalte die fehlerhafte Umgebung für die Diagnose. Verwende beim Upgrade niemals down -v.

## Häufige Fehler

- **Image fehlt** – Prüfe Registry-Sichtbarkeit und exakten Tag. Nutze vor dem ersten Release den Quellbuild.

- **Anmeldeschleife** – Vergleiche Browseradresse mit KABA_URL einschließlich Schema und Port. Prüfe Proxy-Header und TLS. Erlaube keine pauschalen Origins.

- **Leere Instanz** – Stoppe Schreibzugriffe. Vergleiche Projektname und Volumes mit dem bisherigen Stack, bevor du erneut ein Administratorkonto anlegst.

- **Vorschau oder PDF läuft in ein Zeitlimit** – Teste eine kleine Datei, prüfe freien Speicher und Proxy-Grenzen, danach Office und Chromium. Senke die Parallelität, bevor du Grenzen anhebst.

---

[Konten, E-Mail, Kalender und API](integrations.de.md) · [Konfigurationsreferenz](settings.de.md)
