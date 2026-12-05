#!/bin/sh
# Runs once, the first time the Postgres container starts with an empty data folder.
#
# Creates one database and one login per service. Each login may connect only to its own database, so
# "no service reads another's database" is enforced by Postgres itself, not just by convention.
set -eu

SERVICES="registration allocation evaluation results notification public_read"

for svc in $SERVICES; do
  echo "creating database and login for: $svc"
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<SQL
CREATE ROLE ${svc} LOGIN PASSWORD '${SERVICE_DB_PASSWORD}';
CREATE DATABASE ${svc} OWNER ${svc};
-- By default every login may connect to every database. Take that away, then give it back only to the owner.
REVOKE CONNECT ON DATABASE ${svc} FROM PUBLIC;
GRANT CONNECT ON DATABASE ${svc} TO ${svc};
SQL
done
