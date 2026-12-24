# KaBa

Kanban für Teams mit gemeinsamen Boards, Karten, Dateien, Formularen und Kommentaren.

[English](README.md) · [Einstellungen](.env.example) · [Sicherheit](SECURITY.md) · [Lizenz](LICENSE)

## Lokal starten

Docker Compose v2 und OpenSSL vorausgesetzt, im Projektverzeichnis ausführen.

    sh tools/init-env.sh
    docker compose up -d --build
    docker compose logs app

Öffne http://localhost:8080 und lege mit dem Einrichtungsschlüssel aus dem privaten App-Log das erste Konto an. Halte den Schlüssel und die Datei .env geheim. Prüfe /api/health.

Compose baut das Image lokal. Für einen anderen Host-Port ändere KABA_PORT und KABA_URL in .env. Im Container bleibt Port 3000. Für externen Zugriff nutze einen HTTPS-Reverse-Proxy mit WebSocket-Unterstützung und setze KABA_URL auf die öffentliche Adresse. Sichere Datenbank, Dateien und Konfiguration getrennt vom Server und teste die Wiederherstellung vor Updates.

Der Docker-Build stellt den Quellcode unter /kaba-source.tar.gz bereit. Den Link findest du bei der Anmeldung und im Menü der Boardübersicht. Pflege SOURCE.txt bei Änderungen und nimm niemals Geheimnisse auf.
