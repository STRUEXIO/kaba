<h1 align="center"><img src="apps/web/public/icon.svg" width="78" alt=""><br>KaBa</h1>

<p align="center"><strong>Self-hosted Kanban boards for teams</strong><br>Turn requests into cards, plan dependencies and review files together.</p>

<p align="center"><a href="README.de.md">Deutsch</a> · <a href="#run-locally">Install</a> · <a href="docs/guide/README.md">Handbook</a> · <a href="#portainer">Portainer</a> · <a href="SECURITY.md">Security</a> · <a href="LICENSE">AGPL-3.0-only</a></p>

![Bakery website project from idea to completion](docs/images/en/board.png)

KaBa supports English and German. [Choose a language for the web app, mobile app and notifications](docs/languages.md#english).

## From a request to a finished task

1. **Collect requests.** Connect a form to a board, map answers to fields and choose a destination column.
2. **Plan the work.** Assign owners and dates. Switch between board, table, calendar and timeline to check dependencies.
3. **Review a card.** Keep checklists, comments and attachments together. Preview Office documents and PDFs without leaving the card.
4. **Automate follow-up.** Use rules to add labels or move cards when a deadline arrives. Filter dashboards by team or status.

| Card details | Timeline and dependencies |
|---|---|
| [![KaBa card](docs/images/en/card.png)](docs/images/en/card.png) | [![KaBa timeline](docs/images/en/timeline.png)](docs/images/en/timeline.png) |

## Run locally

In the extracted release directory, use Docker Compose v2, OpenSSL and a POSIX shell. The configured image reference is `ghcr.io/struexio/kaba:0.109.0`.

    sh tools/init-env.sh
    docker compose up -d
    docker compose logs app

Open http://localhost:8080 and enter the setup key from the private app log to create the first administrator. Keep the log and .env private. Check /api/health. To change the host port, set KABA_PORT=8090 and KABA_URL=http://localhost:8090 in .env and run Compose again. The container port stays 3000.

Before the first published image or for development, replace both Compose commands above with the following.

    docker compose -f docker-compose.build.yml up -d --build
    docker compose -f docker-compose.build.yml logs app

## Documentation

[Installation and first login](docs/guide/install.md) · [Boards, people and cards](docs/guide/boards.md) · [Views, planning and reporting](docs/guide/planning.md) · [Forms, rules and imports](docs/guide/intake.md) · [Accounts, email, calendars and API](docs/guide/integrations.md) · [Backup, recovery and troubleshooting](docs/guide/operations.md) · [Configuration reference](docs/guide/settings.md)

## Portainer

Create a Docker Standalone stack from [docker-compose.yml](docker-compose.yml). Set KABA_URL, KABA_SECRET and DB_PASSWORD as stack variables. Generate separate values using `openssl rand -hex 48` and `openssl rand -hex 32`. Preserve these values during upgrades. The default binding is loopback only. For remote use, configure an HTTPS proxy with WebSocket support on the host or join a shared proxy network and route to app:3000. Set KABA_URL to the exact public URL.

## Operations

Review [settings](.env.example) before enabling mail or calendar integrations. Public file uploads require a scanner. For the included scanner set COMPOSE_PROFILES=virenscan and KABA_CLAMAV=clamav:3310. Back up PostgreSQL, files and secrets off-host and test restoration before upgrading. Keep the same Compose project name. Pull the new release with `docker compose pull`, then run `docker compose up -d`.

Managed hosting is available by subscription from [STRUEX](https://kaba-app.de).

## Source and licenses

The login screen and board menu link to `/kaba-source.tar.gz`. For manual builds run `node tools/source.mjs` and copy the archive into apps/web/dist after building.

[AGPL-3.0-only](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.txt) · [Container sources](docs/licenses/README.md) · [Contributing](CONTRIBUTING.md)
