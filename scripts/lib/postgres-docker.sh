#!/usr/bin/env bash
# Gemeinsame Postgres-Container-Erkennung (Compose + Swarm)

resolve_postgres_container() {
  if [[ -n "${POSTGRES_CONTAINER:-}" ]]; then
    printf '%s' "$POSTGRES_CONTAINER"
    return 0
  fi

  local stack="${STACK_NAME:-festschmiede}"
  local name

  name=$(docker ps --format '{{.Names}}' | grep -E "^${stack}_postgres\\.[0-9]+" | head -1) || true
  if [[ -n "$name" ]]; then
    printf '%s' "$name"
    return 0
  fi

  if docker ps --format '{{.Names}}' | grep -qx 'festschmiede-postgres'; then
    printf '%s' 'festschmiede-postgres'
    return 0
  fi

  printf '%s' 'festschmiede-postgres'
}

postgres_container_running() {
  local container="$1"
  docker ps --format '{{.Names}}' | grep -qx "$container"
}

wait_for_postgres_ready() {
  local timeout="${1:-90}"
  local container="" i

  for ((i=1; i<=timeout; i++)); do
    container="$(resolve_postgres_container)"
    if postgres_container_running "$container"; then
      if docker exec "$container" pg_isready -U "${POSTGRES_USER:-festschmiede}" -d "${POSTGRES_DB:-festschmiede}" >/dev/null 2>&1; then
        printf '%s' "$container"
        return 0
      fi
    fi
    sleep 1
  done

  return 1
}

pause_app_services_for_db_restore() {
  local stack="${STACK_NAME:-festschmiede}"

  if [[ "${DEPLOYMENT_MODE:-}" == "swarm" ]]; then
    docker service scale "${stack}_backend=0" "${stack}_frontend=0" >>/dev/null 2>&1 || true
    sleep 3
    return 0
  fi

  docker compose -f docker-compose.yml stop backend frontend >>/dev/null 2>&1 || true
  sleep 2
}

terminate_db_connections() {
  local container="$1"
  local db="${2:-${POSTGRES_DB:-festschmiede}}"
  local user="${POSTGRES_USER:-festschmiede}"

  docker exec "$container" psql -U "$user" -d postgres -v ON_ERROR_STOP=0 -c \
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${db}' AND pid <> pg_backend_pid();" \
    >/dev/null 2>&1 || true
}

# Passt Dumps neuerer pg_dump-Versionen an den Server im Container an. Geändert wird nur der
# Kopf vor dem ersten Objekt (und die Schlusszeile \unrestrict), nie die Daten.
adapt_dump_for_server() {
  local container="$1"
  local user="${POSTGRES_USER:-festschmiede}"
  local version header='1,/^(CREATE|ALTER|DROP|COPY|INSERT) /'
  local -a filter=(-e '')

  version="$(docker exec "$container" psql -U "$user" -d postgres -tAc 'SHOW server_version_num')" || return 1
  # transaction_timeout gibt es erst ab PostgreSQL 17.
  if [[ "$version" -lt 170000 ]]; then
    filter+=(-e "${header}{/^SET transaction_timeout = 0;\$/d;}")
  fi
  # Ältere psql-Versionen kennen \restrict/\unrestrict nicht.
  if ! docker exec "$container" psql --help=commands | grep -F '\restrict' >/dev/null; then
    filter+=(-e "${header}{/^\\\\restrict [A-Za-z0-9]+\$/d;}" -e '/^\\unrestrict [A-Za-z0-9]+$/d')
  fi
  LC_ALL=C sed -E "${filter[@]}"
}

# Spielt das Backup in eine Zwischendatenbank ein und ersetzt die Zieldatenbank erst nach Erfolg.
# Schlägt etwas fehl, bleibt die Zieldatenbank unverändert.
restore_dump_into_target_database() {
  local container="$1" backup_file="$2"
  local db="${POSTGRES_DB:-festschmiede}"
  local user="${POSTGRES_USER:-festschmiede}"
  # Feste Namen: Aus dem Zielnamen abgeleitete würde PostgreSQL bei 63 Bytes kürzen, womöglich auf den Zielnamen.
  local new_db="festschmiede_restore_neu" old_db="festschmiede_restore_alt"
  local tail_text
  local -a admin=(docker exec "$container" psql -X -q -U "$user" -d postgres -v ON_ERROR_STOP=1)

  if [[ "$db" == "$new_db" || "$db" == "$old_db" ]]; then
    echo "Fehler: Der Datenbankname '${db}' ist für die Wiederherstellung reserviert." >&2
    return 1
  fi

  tail_text="$(gunzip -c "$backup_file" | tail -n 20)" || return 1
  if [[ "$tail_text" != *'-- PostgreSQL database dump complete'* ]]; then
    echo "Fehler: Backup ist unvollständig (Endmarkierung von pg_dump fehlt)." >&2
    return 1
  fi

  "${admin[@]}" -c "DROP DATABASE IF EXISTS \"${new_db}\";" \
    -c "CREATE DATABASE \"${new_db}\" OWNER \"${user}\";" || return 1

  if ! gunzip -c "$backup_file" | adapt_dump_for_server "$container" \
    | docker exec -i "$container" psql -X -q -U "$user" -d "$new_db" -v ON_ERROR_STOP=1 >/dev/null; then
    "${admin[@]}" -c "DROP DATABASE IF EXISTS \"${new_db}\";" || true
    return 1
  fi

  "${admin[@]}" -c "DROP DATABASE IF EXISTS \"${old_db}\";" || return 1
  terminate_db_connections "$container" "$db"
  if ! "${admin[@]}" --single-transaction \
    -c "ALTER DATABASE \"${db}\" RENAME TO \"${old_db}\";" \
    -c "ALTER DATABASE \"${new_db}\" RENAME TO \"${db}\";"; then
    "${admin[@]}" -c "DROP DATABASE IF EXISTS \"${new_db}\";" || true
    return 1
  fi
  "${admin[@]}" -c "DROP DATABASE IF EXISTS \"${old_db}\";" \
    || echo "Hinweis: Alte Datenbank '${old_db}' konnte nicht entfernt werden." >&2
}
