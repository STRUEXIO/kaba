# Installation and first login

[KaBa handbook](README.md) · [Deutsch](install.de.md)

## 1. Pick a deployment

Use Docker with Compose v2 on a host with persistent storage. Extract the complete source archive into a dedicated directory. Run all commands from that directory. Keep its name stable because Compose uses it to identify volumes.

Run the following once with OpenSSL and a POSIX shell. It creates a private .env and refuses to replace an existing file.

```sh
docker compose version
sh tools/init-env.sh
docker compose config --quiet
```

**Released image** — Check that the exact tag in [Compose](../../docker-compose.yml) exists in the registry. If it does, run these commands.

```sh
docker compose pull
docker compose up -d
docker compose ps
docker compose logs --tail=80 app
```

**Source build** — Before the first image is available, use this alternative. Keep the same -f option for later commands, including logs, stop and backup.

```sh
docker compose -f docker-compose.build.yml config --quiet
docker compose -f docker-compose.build.yml up -d --build
docker compose -f docker-compose.build.yml logs --tail=80 app
```

## 2. Claim the instance

Keep the site private. Open http://localhost:8080 on the host. Enter the setup key from the private app log or the configured KABA_SETUP_KEY. Create the administrator with the address configured in KABA_ADMIN_EMAIL if set. Sign out and back in. Never post the log.

Check the health endpoint and download the source archive. A successful health response alone does not test authentication or uploads.

```sh
curl -fsS http://localhost:8080/api/health
curl -fsS http://localhost:8080/kaba-source.tar.gz -o /tmp/kaba-check.tar.gz
tar -tzf /tmp/kaba-check.tar.gz | head
```

## 3. Change ports or add HTTPS

For another local port set KABA_PORT=8090 and KABA_URL=http://localhost:8090, then recreate the app with Compose up -d. Leave the internal port at 3000. The host binding is restricted to 127.0.0.1. On a remote server localhost in your browser refers to your own device.

For a host-based Caddy proxy, point DNS at your server, allow HTTPS, set KABA_URL=https://boards.example.org and replace the example domain below. Preserve the request host, scheme and WebSocket upgrades. Test with two signed-in browsers by moving a card.

```caddyfile
boards.example.org {
    reverse_proxy 127.0.0.1:8080
}
```

## 4. Portainer

In Docker Standalone choose Stacks → Add stack. Give the stack a permanent name. Paste the release Compose file into the editor. Set KABA_URL and generate separate KABA_SECRET and DB_PASSWORD values with the commands below. Store them in the stack environment. Deploy, check postgres and app, then open the app logs privately.

```sh
openssl rand -hex 48
openssl rand -hex 32
```

A proxy in another container needs a network shared with app. Retain the default network for database access, add the proxy network only to app and target app:3000. Never publish PostgreSQL or ClamAV ports.

## Use a published image without compiling

After a release, download its docker-compose.yml and .env.example together with tools/init-env.sh, preserving the tools directory. Alternatively use the Portainer editor above. The release file contains no build step. Leave KABA_IMAGE unset for the exact release, or set `KABA_IMAGE=ghcr.io/struexio/kaba:latest` to follow the latest stable image on your next pull. This does not schedule automatic upgrades. Pull on an AMD64 or ARM64 host, then verify the running image.

```sh
docker compose config --images
docker compose pull app
docker compose up -d
docker compose images app
```

---

[KaBa handbook](README.md) · [Boards, people and cards](boards.md)
