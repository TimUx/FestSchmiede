#!/usr/bin/env bash
# Sichern und Wiederherstellen mit dem echten Backend-Image: über die Plattform-API, mit alten Dumps
# (pg_dump 17/18), mit defekten Dumps, per postgres-restore.sh und gegen andere PostgreSQL-Versionen.
# Verwendet ausschließlich eigene Container, ein eigenes Netz und ein temporäres Verzeichnis.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
IMAGE="${BACKUP_TEST_IMAGE:-}"
PG_IMAGE="$(sed -nE 's/^ *image: (postgres:[^ ]+)$/\1/p' "$ROOT/docker-compose.yml" | head -1)"
ID="fsbackup-$$-$RANDOM"
PG="${ID}-pg"
APP="${ID}-app"
TMP="$(mktemp -d)"
DB_PASSWORD="$(openssl rand -hex 24)"
ADMIN_PASSWORD="$(openssl rand -hex 24)"
CONTAINERS=()

cleanup() {
  local rc=$?
  if [[ $rc -ne 0 ]]; then docker logs --tail 40 "$APP" 2>&1 || true; fi
  for name in "${CONTAINERS[@]}"; do docker rm -fv "$name" >/dev/null 2>&1 || true; done
  docker network rm "$ID" >/dev/null 2>&1 || true
  rm -rf "$TMP"
  exit "$rc"
}
trap cleanup EXIT

ok() { echo "  ✓ $*"; }
fail() { echo "  ✗ $*" >&2; exit 1; }

start_postgres() { # name image
  CONTAINERS+=("$1")
  docker run -d --name "$1" --network "$ID" -e POSTGRES_USER=festschmiede -e POSTGRES_DB=festschmiede \
    -e POSTGRES_PASSWORD="$DB_PASSWORD" "$2" >/dev/null
  for _ in $(seq 60); do
    # Über TCP prüfen: Der temporäre Server der Initialisierung lauscht nur auf dem Socket.
    docker exec "$1" pg_isready -h 127.0.0.1 -U festschmiede -d festschmiede >/dev/null 2>&1 && return 0
    sleep 1
  done
  fail "PostgreSQL ($2) startet nicht"
}

sql() { docker exec -i "$PG" psql -X -U festschmiede -d festschmiede -v ON_ERROR_STOP=1 -qtA "$@"; }

# Inhalt aller Tabellen außer dem Audit-Log, das die App beim Sichern und Wiederherstellen fortschreibt
fingerprint() {
  sql -c "SELECT format('SELECT %L, count(*), md5(coalesce(string_agg(t::text, E''\n'' ORDER BY t::text), '''')) FROM public.%I t;', relname, relname)
            FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relname !~* 'platform_?audit'
           ORDER BY relname" | sql
  sql -c "SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype <> 'n' ORDER BY 1, 2"
  sql -c "SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1"
}

api() { # methode pfad [json] → "<status> <body>"
  docker exec -e M="$1" -e P="$2" -e B="${3:-}" -e T="${TOKEN:-}" "$APP" node -e '
    const { M, P, B, T } = process.env;
    fetch("http://127.0.0.1:3001/api" + P, { method: M, body: B || undefined,
      headers: { "content-type": "application/json", ...(T ? { authorization: "Bearer " + T } : {}) } })
      .then(async (r) => console.log(r.status, await r.text()))
      .catch((e) => { console.error(e); process.exit(1); });'
}

expect_status() { # erwartet antwort beschreibung
  [[ "$2" == "$1 "* ]] || fail "$3: erwartet HTTP $1, erhalten: ${2:0:400}"
}

change_data() {
  sql -c "DROP TABLE backup_probe" \
    -c "CREATE TABLE spaetere_migration (id int PRIMARY KEY, tenant text REFERENCES tenants(id))" \
    -c "UPDATE platform_users SET email = 'veraendert@example.org'"
}

expect_restored() {
  [[ "$(fingerprint)" == "$EXPECTED" ]] || { diff <(echo "$EXPECTED") <(fingerprint) | head -20 >&2; fail "$1: Daten weichen ab"; }
  ok "$1"
}

if [[ -z "$IMAGE" ]]; then
  IMAGE="$ID"
  docker build -q -t "$IMAGE" "$ROOT/backend" >/dev/null
fi
docker network create "$ID" >/dev/null

echo "=== Backup und Restore mit ${PG_IMAGE} ==="
start_postgres "$PG" "$PG_IMAGE"
CONTAINERS+=("$APP")
docker run -d --name "$APP" --network "$ID" \
  -e DATABASE_URL="postgresql://festschmiede:${DB_PASSWORD}@${PG}:5432/festschmiede" \
  -e POSTGRES_PASSWORD="$DB_PASSWORD" -e JWT_SECRET="$(openssl rand -hex 32)" \
  -e APP_ENCRYPTION_KEY="$(openssl rand -hex 32)" \
  -e PLATFORM_ADMIN_EMAIL=backup-test@example.org -e PLATFORM_ADMIN_PASSWORD="$ADMIN_PASSWORD" \
  -e FESTSCHMIEDE_CI=1 -e CORS_ORIGIN=http://localhost:5173 "$IMAGE" >/dev/null
for _ in $(seq 60); do
  [[ "$(api GET /health 2>/dev/null || true)" == 200* ]] && break
  sleep 2
done
expect_status 200 "$(api GET /health)" "Backend-Start"

# Zeilen, die wie Steuerzeilen eines Dumps aussehen, müssen als Daten erhalten bleiben.
sql <<'SQL'
CREATE TABLE backup_probe (id serial PRIMARY KEY, inhalt text);
INSERT INTO backup_probe (inhalt) VALUES ('Äpfel & Würstchen 🎪'), (E'mehr\nzeilig\t\\.'), (NULL);
CREATE TABLE backup_probe_text (inhalt text);
INSERT INTO backup_probe_text VALUES ('SET transaction_timeout = 0;'), ('\unrestrict abc'), ('COMMIT;');
SQL

login="$(api POST /platform/auth/login "{\"email\":\"backup-test@example.org\",\"password\":\"${ADMIN_PASSWORD}\"}")"
expect_status 200 "$login" "Plattform-Login"
TOKEN="$(node -e 'const b=JSON.parse(process.argv[1]);process.stdout.write(b.token||b.accessToken||"")' "${login#* }")"
[[ -n "$TOKEN" ]] || fail "Login ohne Token"
EXPECTED="$(fingerprint)"

backup="$(api POST /platform/backups/full)"
expect_status 201 "$backup" "Backup erstellen"
FULL="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).filename)' "${backup#* }")"
if docker exec "$APP" gunzip -c "/app/backups/$FULL" | sed '/^CREATE /q' | grep -q transaction_timeout; then
  fail "Backup stammt nicht von pg_dump der Server-Hauptversion"
fi
ok "Backup über die API passt zur Serverversion"

restore() { api POST "/platform/backups/$1/restore" '{"confirm":true}'; }
change_data
expect_status 200 "$(restore "$FULL")" "Restore"
expect_restored "Restore über die API stellt alle Daten wieder her"

# So entstanden Backups bis v2.7.7: pg_dump 18 (bis v2.5.6) bzw. 17, vor Migrationen ohne --clean
for major in 17 18; do
  for kind in full pre-migrate; do
    name="${kind}-alt${major}.sql.gz"
    clean=""; [[ "$kind" == full ]] && clean="--clean --if-exists"
    docker exec -e PGPASSWORD="$DB_PASSWORD" "$APP" sh -c "set -o pipefail; /usr/libexec/postgresql${major}/pg_dump \
      -h $PG -U festschmiede -d festschmiede --no-owner --no-acl $clean | gzip > /app/backups/$name"
    docker exec "$APP" gunzip -c "/app/backups/$name" | grep -c '^SET transaction_timeout = 0;$' | grep -qx 2 \
      || fail "$name: Testvoraussetzung fehlt"
    change_data
    expect_status 200 "$(restore "$name")" "Restore $name"
    expect_restored "Altes Backup mit transaction_timeout: $name"
  done
done

docker cp -q "$APP:/app/backups/." "$TMP/backups"
make_broken() { # name; liest SQL von stdin
  gzip >"$TMP/$1"
  docker cp -q "$TMP/$1" "$APP:/app/backups/$1"
}
gunzip -c "$TMP/backups/$FULL" | sed 's/^-- PostgreSQL database dump complete$/SELECT 1 FROM gibt_es_nicht;\n&/' | make_broken full-fehler.sql.gz
gunzip -c "$TMP/backups/$FULL" | sed -n '1,200p' | make_broken full-unvollstaendig.sql.gz
size="$(wc -c <"$TMP/backups/$FULL")"
head -c "$((size * 2 / 3))" "$TMP/backups/$FULL" >"$TMP/full-abgeschnitten.sql.gz"
docker cp -q "$TMP/full-abgeschnitten.sql.gz" "$APP:/app/backups/full-abgeschnitten.sql.gz"
for name in full-fehler full-unvollstaendig full-abgeschnitten; do
  answer="$(restore "$name.sql.gz")"
  expect_status 422 "$answer" "$name"
  if [[ "$name" == full-fehler && "$answer" != *gibt_es_nicht* ]]; then fail "Ursache fehlt in der Meldung: $answer"; fi
  expect_restored "Fehler wird gemeldet, Datenbank unverändert: $name"
done
expect_status 200 "$(api GET /health)" "Backend nach fehlgeschlagenen Restores"

echo "=== scripts/backup/postgres-restore.sh ==="
# Kopie ohne docker-compose.yml, damit das Skript keine Dienste dieses Rechners anhält.
mkdir -p "$TMP/install/scripts"
cp -r "$ROOT/scripts/backup" "$ROOT/scripts/lib" "$TMP/install/scripts/"
script_restore() {
  POSTGRES_CONTAINER="$PG" POSTGRES_USER=festschmiede POSTGRES_DB="${2:-festschmiede}" DEPLOYMENT_MODE=compose CONFIRM=1 \
    bash "$TMP/install/scripts/backup/postgres-restore.sh" "$1" >"$TMP/restore.log" 2>&1
}
for name in "$FULL" full-alt17.sql.gz pre-migrate-alt18.sql.gz; do
  change_data
  script_restore "$TMP/backups/$name" || { cat "$TMP/restore.log" >&2; fail "Skript-Restore $name"; }
  expect_restored "Skript stellt wieder her: $name"
done
for name in full-fehler full-unvollstaendig full-abgeschnitten; do
  if script_restore "$TMP/$name.sql.gz"; then fail "Skript meldet Erfolg für $name"; fi
  expect_restored "Skript meldet Fehler, Datenbank unverändert: $name"
done
long_db="$(printf 'd%.0s' $(seq 63))" # längster erlaubter Name
sql -c "CREATE DATABASE $long_db"
docker exec "$PG" psql -X -q -U festschmiede -d "$long_db" -c "CREATE TABLE bestand (id int)"
if script_restore "$TMP/full-fehler.sql.gz" "$long_db"; then fail "Skript meldet Erfolg trotz Fehler"; fi
docker exec "$PG" psql -X -qtA -U festschmiede -d "$long_db" -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM bestand" >/dev/null \
  || fail "Langer Datenbankname: Bestand verloren"
script_restore "$TMP/backups/$FULL" "$long_db" || { cat "$TMP/restore.log" >&2; fail "Langer Datenbankname"; }
docker exec "$PG" psql -X -qtA -U festschmiede -d "$long_db" -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM backup_probe" | grep -qx 3 \
  || fail "Langer Datenbankname: Daten fehlen"
ok "Datenbankname mit 63 Zeichen"
[[ "$(sql -c "SELECT count(*) FROM pg_database WHERE datname LIKE '%restore%'")" == 0 ]] || fail "Zwischendatenbank blieb zurück"

echo "=== Andere Serverversionen (externe Datenbank) ==="
for major in 15 17 18; do
  name="${ID}-pg${major}"
  start_postgres "$name" "postgres:${major}-alpine"
  gunzip -c "$TMP/backups/$FULL" | sed -E '/^\\(un)?restrict /d' \
    | docker exec -i "$name" psql -X -q -U festschmiede -d festschmiede -v ON_ERROR_STOP=1 >/dev/null
  docker exec "$APP" node -e '
    const { createPgDumpGzip, restorePgDumpGzip } = require("/app/dist/src/platform/backup/pgTools.js");
    const db = { host: process.argv[1], port: 5432, user: "festschmiede", password: process.env.POSTGRES_PASSWORD, database: "festschmiede" };
    createPgDumpGzip("/tmp/v.sql.gz", db).then(() => restorePgDumpGzip("/tmp/v.sql.gz", db))
      .then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });' "$name"
  PG_MAIN="$PG"; PG="$name"; actual="$(fingerprint)"; PG="$PG_MAIN"
  [[ "$actual" == "$EXPECTED" ]] || { diff <(echo "$EXPECTED") <(echo "$actual") | head >&2; fail "PostgreSQL $major: Daten weichen ab"; }
  ok "PostgreSQL $major"
  docker rm -fv "$name" >/dev/null
done

echo "OK"
