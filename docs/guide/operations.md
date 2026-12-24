# Backup, recovery and troubleshooting

[KaBa handbook](README.md) · [Deutsch](operations.de.md)

## Verify a backup

The backup service runs at startup and daily at BACKUP_TIME in TZ. It creates a PostgreSQL custom dump and a separate gzip file archive. Read status.json and match both paths to the same successful run. Retention uses BACKUP_KEEP_DAYS. A local volume is lost if the host fails.

```sh
docker compose logs --tail=20 backup
docker compose exec -T backup cat /backups/status.json
```

Copy the matching pair to a private directory outside the source tree. Replace STAMP with the actual suffix. Copy the files to encrypted off-host storage, together with a separately protected copy of the exact configuration, secrets and image version. The two snapshots run sequentially. For a consistent maintenance copy pause writes before restarting backup and wait for a new successful pair.

```sh
umask 077
mkdir -p ../kaba-recovery
docker compose cp backup:/backups/db/kaba-STAMP.dump ../kaba-recovery/db.dump
docker compose cp backup:/backups/files/kaba-files-STAMP.tar.gz ../kaba-recovery/files.tar.gz
tar -tzf ../kaba-recovery/files.tar.gz >/dev/null
```

## Restore drill on a disposable host

Use an isolated host, a new empty directory and fresh volumes. Block outbound mail, webhooks and calendar traffic before starting restored data. Use the original release, database settings and secrets. Change the test URL and port. The example assumes a released image and the sibling recovery directory above. Stop on any error. Never run these commands against production.

```sh
set -e
export COMPOSE_PROJECT_NAME=kaba_restore_test
docker compose up -d --wait postgres
docker compose exec -T postgres sh -c 'pg_restore --exit-on-error --no-owner -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < ../kaba-recovery/db.dump
docker compose run --rm -T --no-deps --user 0 --entrypoint tar app -xzf - -C /data < ../kaba-recovery/files.tar.gz
docker compose up -d app
docker compose ps
```

Check login, a known board, an old attachment, a new upload and the source download. Record recovery time and the date of the latest restored card. If files fail, check the volume, timestamp pair and file ownership. If encrypted settings fail, verify the original keys.

## Upgrade and rollback

Read the release notes. Test the backup, record the old image and compare the new Compose and .env.example with your configuration. Keep the same project name and secrets. Update the image pin or remove an outdated KABA_IMAGE override. Pull and recreate as shown below. In Portainer update the existing stack and retain its variables.

```sh
docker compose config --quiet
docker compose pull
docker compose up -d
docker compose ps
```

Repeat the restore checks. If migrations changed the database, restore the previous backup pair with the previous image in isolation before switching traffic. Keep the failed environment for diagnosis. Never use down -v during an upgrade.

## Common failures

- **Image pull fails** — Check registry visibility and the exact tag. Use the source build before the first release.

- **Login loop** — Compare the browser address with KABA_URL including scheme and port. Check forwarded headers and TLS. Avoid broadly trusting origins.

- **Empty instance** — Stop writes. Compare the project name and volume mounts with the previous stack before creating another administrator.

- **Preview or PDF times out** — Test a small file, check free memory and proxy limits, then inspect Office and Chromium settings. Reduce concurrency before increasing limits.

---

[Accounts, email, calendars and API](integrations.md) · [Configuration reference](settings.md)
