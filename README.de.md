<h1 align="center"><img src="apps/web/public/icon.svg" width="78" alt=""><br>KaBa</h1>

<p align="center"><strong>Kanban für Teams auf dem eigenen Server</strong><br>Aus Anfragen werden Karten. Plant Abhängigkeiten und prüft Dateien direkt im Board.</p>

<p align="center"><a href="README.md">English</a> · <a href="#lokal-starten">Installation</a> · <a href="docs/guide/README.de.md">Handbuch</a> · <a href="#portainer">Portainer</a> · <a href="SECURITY.md">Security</a> · <a href="LICENSE">AGPL-3.0-only</a></p>

![Website-Projekt einer Bäckerei von der Idee bis zur Fertigstellung](docs/images/board.png)

Das Beispiel zeigt den Website-Relaunch einer fiktiven Bäckerei.

[Sprache für Web, App und Benachrichtigungen einstellen](docs/languages.md#deutsch)

## Von der Anfrage zur fertigen Aufgabe

1. **Anfragen sammeln.** Verknüpfe ein Formular mit einem Board, ordne Antworten den Feldern zu und wähle eine Zielspalte.
2. **Arbeit planen.** Lege Zuständigkeiten und Fristen fest. Wechsle zwischen Board, Tabelle, Kalender und Zeitleiste.
3. **Ergebnisse prüfen.** Nutze Checklisten und Kommentare und öffne Office-Dateien und PDFs direkt in der Karte.
4. **Nachfassen automatisieren.** Lass Regeln bei Fristen Labels setzen oder Karten verschieben. Filtere Übersichten nach Team oder Status.

| Kartendetails | Zeitleiste und Abhängigkeiten |
|---|---|
| [![KaBa-Karte](docs/images/card.png)](docs/images/card.png) | [![KaBa-Zeitachse](docs/images/timeline.png)](docs/images/timeline.png) |

## Lokal starten

Im entpackten Release-Verzeichnis benötigst du Docker Compose v2, OpenSSL und eine POSIX-Shell. Die Compose-Datei verweist auf `ghcr.io/struexio/kaba:0.109.0`.

    sh tools/init-env.sh
    docker compose up -d
    docker compose logs app

Öffne http://localhost:8080 und lege mit dem Einrichtungsschlüssel aus dem privaten App-Log das erste Administratorkonto an. Halte Log und .env geheim. Prüfe /api/health. Für einen anderen Host-Port setze KABA_PORT=8090 und KABA_URL=http://localhost:8090 in .env und starte Compose erneut. Der Container bleibt auf Port 3000.

Vor dem ersten veröffentlichten Image oder zur Entwicklung ersetze die beiden Compose-Befehle durch folgende Aufrufe.

    docker compose -f docker-compose.build.yml up -d --build
    docker compose -f docker-compose.build.yml logs app

## Dokumentation

[Installation und erste Anmeldung](docs/guide/install.de.md) · [Boards, Personen und Karten](docs/guide/boards.de.md) · [Ansichten, Planung und Berichte](docs/guide/planning.de.md) · [Formulare, Regeln und Import](docs/guide/intake.de.md) · [Konten, E-Mail, Kalender und API](docs/guide/integrations.de.md) · [Sicherung, Wiederherstellung und Fehlersuche](docs/guide/operations.de.md) · [Konfigurationsreferenz](docs/guide/settings.de.md)

## Portainer

Erstelle einen Docker-Standalone-Stack mit [docker-compose.yml](docker-compose.yml). Hinterlege KABA_URL, KABA_SECRET und DB_PASSWORD als Stack-Variablen. Erzeuge getrennte Geheimnisse mit `openssl rand -hex 48` und `openssl rand -hex 32`. Behalte beide bei Updates bei. Der Port ist nur lokal gebunden. Nutze für externe Zugriffe einen HTTPS-Proxy mit WebSocket-Unterstützung auf dem Host oder ein gemeinsames Proxy-Netzwerk mit Ziel app:3000. Setze KABA_URL auf die exakte öffentliche URL.

## Betrieb

Prüfe die [Einstellungen](.env.example) für Mail und Kalender. Für öffentliche Datei-Uploads brauchst du einen Scanner. Den enthaltenen Scanner aktivierst du mit COMPOSE_PROFILES=virenscan und KABA_CLAMAV=clamav:3310. Sichere Datenbank, Dateien und Geheimnisse extern und teste die Wiederherstellung vor Updates. Behalte den Compose-Projektnamen bei. Aktualisiere die Release-Dateien und führe `docker compose pull` und `docker compose up -d` aus.

KaBa gibt es auch als [gehostetes Abo bei STRUEX](https://kaba-app.de).

## Quellcode und Lizenzen

Anmeldung und Board-Menü verlinken auf `/kaba-source.tar.gz`. Für manuelle Builds führe `node tools/source.mjs` aus und kopiere das Archiv nach dem Build nach apps/web/dist.

[AGPL-3.0-only](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.txt) · [Container sources](docs/licenses/README.md) · [Contributing](CONTRIBUTING.md)
