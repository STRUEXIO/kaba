#!/bin/sh
set -eu
umask 077
set -C
test ! -e .env || { echo '.env already exists' >&2; exit 1; }
secret=$(openssl rand -hex 48)
db=$(openssl rand -hex 32)
sed -e "s/^KABA_SECRET=$/KABA_SECRET=$secret/" -e "s/^DB_PASSWORD=$/DB_PASSWORD=$db/" .env.example >.env
