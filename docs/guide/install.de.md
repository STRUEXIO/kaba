# Installation und erste Anmeldung

[KaBa-Handbuch](README.de.md) · [English](install.md)

## 1. Installationsweg wählen

Verwende Docker mit Compose v2 auf einem Host mit dauerhaftem Speicher. Entpacke das vollständige Quellarchiv in einen eigenen Ordner und führe alle Befehle dort aus. Behalte den Namen bei, da Compose darüber die Volumes zuordnet.

Führe diese Befehle einmal mit OpenSSL und einer POSIX-Shell aus. Das Skript legt eine geschützte .env an und überschreibt keine vorhandene Datei.

```sh
docker compose version
sh tools/init-env.sh
docker compose config --quiet
```

**Fertiges Image** – Prüfe, ob die in [Compose](../../docker-compose.yml) eingetragene Version in der Registry verfügbar ist. Falls ja, führe Folgendes aus.

```sh
docker compose pull
docker compose up -d
docker compose ps
docker compose logs --tail=80 app
```

**Quellcode** – Solange das erste Image fehlt, verwende stattdessen diesen Weg. Behalte die Option -f bei späteren Befehlen für Logs, Stoppen und Sicherung bei.

```sh
docker compose -f docker-compose.build.yml config --quiet
docker compose -f docker-compose.build.yml up -d --build
docker compose -f docker-compose.build.yml logs --tail=80 app
```

## 2. Erstes Konto anlegen

Halte die Seite zunächst intern. Öffne auf dem Host http://localhost:8080. Gib den Einrichtungsschlüssel aus dem privaten App-Log oder KABA_SETUP_KEY ein. Falls KABA_ADMIN_EMAIL gesetzt ist, verwende diese Adresse für den Administrator. Melde dich ab und wieder an. Veröffentliche das Log niemals.

Prüfe den Status und lade das Quellarchiv herunter. Eine erfolgreiche Statusabfrage allein prüft weder Anmeldung noch Uploads.

```sh
curl -fsS http://localhost:8080/api/health
curl -fsS http://localhost:8080/kaba-source.tar.gz -o /tmp/kaba-check.tar.gz
tar -tzf /tmp/kaba-check.tar.gz | head
```

## 3. Ports ändern oder HTTPS einrichten

Für einen anderen lokalen Port setze KABA_PORT=8090 und KABA_URL=http://localhost:8090. Erstelle die App mit Compose up -d neu. Der interne Port bleibt 3000. Die Bindung gilt nur für 127.0.0.1. Bei einem entfernten Server meint localhost im Browser dein eigenes Gerät.

Für Caddy auf dem Host richte DNS und HTTPS ein, setze KABA_URL=https://boards.example.org und ersetze die Beispieldomain. Host, Schema und WebSocket-Verbindungen müssen weitergereicht werden. Verschiebe zum Test eine Karte mit zwei angemeldeten Browsern.

```caddyfile
boards.example.org {
    reverse_proxy 127.0.0.1:8080
}
```

## 4. Portainer

Wähle in Docker Standalone Stacks → Add stack. Vergib einen dauerhaften Namen. Kopiere die Release-Compose-Datei in den Editor. Setze KABA_URL und erzeuge getrennte Werte für KABA_SECRET und DB_PASSWORD mit den folgenden Befehlen. Hinterlege sie in der Stack-Umgebung. Starte den Stack, prüfe postgres und app und öffne das App-Log vertraulich.

```sh
openssl rand -hex 48
openssl rand -hex 32
```

Ein Proxy in einem anderen Container braucht ein gemeinsames Netzwerk mit app. Behalte das Standardnetz für die Datenbank, ergänze das Proxy-Netz nur bei app und verwende app:3000 als Ziel. Veröffentliche keine Ports für PostgreSQL oder ClamAV.

## Fertiges Image ohne Kompilieren verwenden

Lade nach einem Release die zugehörigen Dateien docker-compose.yml, .env.example und tools/init-env.sh herunter. Behalte den Ordner tools bei. Alternativ nutze den Portainer-Editor wie oben beschrieben. Die Release-Datei enthält keinen Build-Schritt. Lass KABA_IMAGE für die feste Version ungesetzt oder setze `KABA_IMAGE=ghcr.io/struexio/kaba:latest` für die neueste stabile Version beim nächsten Pull. Dadurch werden keine automatischen Updates geplant. Lade das Image auf einem AMD64- oder ARM64-Host und prüfe anschließend die laufende Version.

```sh
docker compose config --images
docker compose pull app
docker compose up -d
docker compose images app
```

---

[KaBa-Handbuch](README.de.md) · [Boards, Personen und Karten](boards.de.md)
