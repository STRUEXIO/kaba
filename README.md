<h1 align="center"><img src="apps/web/public/icon.svg" width="72" alt="KaBa"><br>KaBa</h1>

<p align="center"><strong>Self-hosted Kanban boards for teams</strong></p>

Plan work on boards, share cards, collect requests through forms and keep files and discussions together. The application interface is primarily German. This source package includes the web client, API, shared code and Expo mobile project.

[Deutsch](README.de.md) · [Settings](.env.example) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [AGPL-3.0-only](LICENSE)

## Local installation

Use Docker Compose v2, OpenSSL and a POSIX shell in the project root.

    sh tools/init-env.sh
    docker compose up -d --build
    docker compose logs app

Visit http://localhost:8080 and use the initial setup key in the private app log to create the administrator. Check /api/health. Keep the key and .env private. The setup script refuses to overwrite an existing .env.

This configuration builds locally. To change the host port, set KABA_PORT and update KABA_URL in .env. The container listens on port 3000. The host binding is loopback only. For remote use, configure an HTTPS reverse proxy with WebSocket support, set the exact public KABA_URL and recreate the containers. Review SMTP, backup retention and file scanning in [.env.example](.env.example). Keep copies of PostgreSQL, files and secrets off the host and test recovery before upgrades.

## Source and dependencies

The Docker build creates /kaba-source.tar.gz from SOURCE.txt. The sign-in screen and board list menu link to it. Keep the manifest in sync with all source and build files. Never add private configuration or keys. For a manual build run node tools/source.mjs and copy the archive into the web distribution directory after building.

See [license inventory](dependencies.json) and [third-party notices](THIRD_PARTY_NOTICES.txt). Dependencies and system packages retain their own licenses. Review notices and source obligations before redistributing binaries.
