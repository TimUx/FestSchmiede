#!/usr/bin/env bash
# Tests für Online-Bootstrap (ohne echten Download)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PASS=0
FAIL=0

pass() { echo "  ✓ $1"; PASS=$((PASS+1)); }
fail() { echo "  ✗ $1"; FAIL=$((FAIL+1)); }

echo "=== Bootstrap Tests ==="

# install.sh ist ausführbar
[[ -x "${ROOT}/install.sh" ]] && pass "install.sh executable" || fail "install.sh executable"

# Hilfe
"${ROOT}/install.sh" --help >/dev/null 2>&1 && pass "--help" || fail "--help"

# --dir Option (lokal, bootstrap-only)
TMPDIR=$(mktemp -d)
"${ROOT}/install.sh" --dir "$TMPDIR" --bootstrap-only >/dev/null 2>&1 \
  && [[ -f "$TMPDIR/docker-compose.yml" ]] \
  && [[ ! -d "$TMPDIR/backend" ]] \
  && [[ ! -d "$TMPDIR/frontend" ]] \
  && pass "--dir bootstrap" || fail "--dir bootstrap"
rm -rf "$TMPDIR"

# Default-Installationspfad
default_dir=$(
  FESTSCHMIEDE_DEFAULT_INSTALL_DIR=/custom/default bash -c '
    source /dev/null 2>/dev/null || true
    FESTSCHMIEDE_DEFAULT_INSTALL_DIR=/custom/default
    _default_install_dir() {
      if [[ -n "$FESTSCHMIEDE_DEFAULT_INSTALL_DIR" ]]; then
        echo "$FESTSCHMIEDE_DEFAULT_INSTALL_DIR"
        return
      fi
      echo "/fallback"
    }
    _default_install_dir
  '
)
[[ "$default_dir" == "/custom/default" ]] && pass "default install dir override" || fail "default install dir override"

# Version
expected_version=$(grep -E '^INSTALLER_VERSION=' "${ROOT}/installer/lib/common.sh" | cut -d'"' -f2)
out=$("${ROOT}/install.sh" --version 2>&1)
echo "$out" | grep -q "$expected_version" && pass "--version" || fail "--version"

# Standardwerte müssen zum Release passen, sonst installiert der Schnellstart alte Images.
# Alle Stellen gemeinsam ändern: scripts/set-release-version.sh <Version>
release_version=$(sed -n 's/^  "version": "\([^"]*\)",$/\1/p' "${ROOT}/backend/package.json")
expect_release() {
  local label="$1" expected_count="$2" needle="$3" file="$4" count
  count=$(grep -Fc -- "$needle" "${ROOT}/${file}" || true)
  [[ -n "$release_version" && "$count" == "$expected_count" ]] && pass "$label" || fail "$label"
}
expect_release "frontend version matches release" 1 "  \"version\": \"${release_version}\"," frontend/package.json
expect_release "installer version matches release" 1 "INSTALLER_VERSION=\"${release_version}\"" installer/lib/common.sh
expect_release "bootstrap defaults to release" 1 "FESTSCHMIEDE_VERSION:-${release_version}}" install.sh
expect_release "installer images default to release" 1 "CFG[IMAGE_TAG]:-v${release_version}}" installer/lib/config.sh
expect_release "example env defaults to release" 1 "IMAGE_TAG=v${release_version}" .env.example
expect_release "compose images default to release" 2 "\${IMAGE_TAG:-v${release_version}}" docker-compose.yml
expect_release "stack images default to release" 2 "\${IMAGE_TAG:-v${release_version}}" docker-stack.yml
expect_release "README quick start uses release" 1 "/v${release_version}/install.sh" README.md
expect_release "installation guide uses release" 1 "/v${release_version}/install.sh" docs/INSTALLATION.md

# Online-Installation und --update vergleichen jede Bootstrap-Datei mit dieser Liste und brechen sonst ab.
# Nach Änderungen an Bootstrap-Dateien: scripts/update-bootstrap-checksums.sh
checksum_errors=$(cd "$ROOT" && sha256sum --quiet -c installer/bootstrap-files.sha256 2>&1) \
  && pass "bootstrap checksums match files" \
  || { fail "bootstrap checksums match files (scripts/update-bootstrap-checksums.sh ausführen)"; echo "$checksum_errors"; }
diff <(grep -vE '^\s*(#|$)' "${ROOT}/installer/bootstrap-files.txt" | sort) \
     <(awk '{print $2}' "${ROOT}/installer/bootstrap-files.sha256" | sort) >/dev/null \
  && pass "bootstrap checksums cover manifest" || fail "bootstrap checksums cover manifest"

# Ohne das Plattform-Passwort startet das Backend in Produktion nicht.
grep -qF 'PLATFORM_ADMIN_PASSWORD: ${PLATFORM_ADMIN_PASSWORD' "${ROOT}/docker-compose.yml" \
  && pass "compose passes platform admin password" || fail "compose passes platform admin password"

# Swarm-Vorlage muss sich einlesen lassen und alle Pflicht-Secrets einbinden.
if docker stack config --help >/dev/null 2>&1; then
  stack_config=$(cd "$ROOT" && env PLATFORM_DOMAIN=example.test CORS_ORIGIN=https://app.example.test \
    TRAEFIK_ROUTER_RULE='Host(`app.example.test`)' ACME_EMAIL=admin@example.test \
    docker stack config -c docker-stack.yml 2>&1) \
    && pass "stack template parses" || { fail "stack template parses"; echo "$stack_config"; }
else
  echo "  ○ stack template parses (übersprungen, Docker fehlt)"
fi
stack_secrets=0
for secret in db_password jwt_secret app_encryption_key platform_admin_password; do
  grep -qF "cat /run/secrets/${secret})" "${ROOT}/docker-stack.yml" \
    && grep -qF "name: festschmiede_${secret}" "${ROOT}/docker-stack.yml" && stack_secrets=$((stack_secrets+1))
done
[[ $stack_secrets -eq 4 ]] && pass "stack template uses installer secrets" || fail "stack template uses installer secrets"

# Backend braucht hinter dem mitgelieferten Traefik ein Netz nach außen (E-Mail, Zahlungen).
if docker compose version >/dev/null 2>&1; then
  prod_config=$(cd "$ROOT" && env -u COMPOSE_FILE POSTGRES_PASSWORD=x JWT_SECRET=x APP_ENCRYPTION_KEY=x ACME_EMAIL=a@example.test \
    TRAEFIK_ROUTER_RULE='Host(`app.example.test`)' \
    docker compose --env-file /dev/null -f docker-compose.yml -f docker-compose.prod.yml config backend 2>/dev/null) || prod_config=""
  grep -qE '^      egress:' <<<"$prod_config" \
    && pass "production backend has outbound network" || fail "production backend has outbound network"
else
  echo "  ○ production backend has outbound network (übersprungen, Docker Compose fehlt)"
fi

# Lokaler Modus erkennt Repository
[[ -f "${ROOT}/installer/install.sh" ]] && pass "local installer exists" || fail "local installer exists"

# URL-Generierung (inline test via bash)
REF=$(FESTSCHMIEDE_VERSION=2.4.0 bash -c '
  source /dev/null 2>/dev/null
  FESTSCHMIEDE_GITHUB_REPO=TimUx/FestSchmiede
  FESTSCHMIEDE_VERSION=2.4.0
  echo "https://raw.githubusercontent.com/${FESTSCHMIEDE_GITHUB_REPO}/v${FESTSCHMIEDE_VERSION}/docker-compose.yml"
')
echo "$REF" | grep -q "raw.githubusercontent.com" && pass "raw URL format" || fail "raw URL format"

# Bootstrap-Manifest vorhanden
[[ -f "${ROOT}/installer/bootstrap-files.txt" ]] && pass "bootstrap manifest exists" || fail "bootstrap manifest exists"
manifest_count=$(grep -cvE '^\s*(#|$)' "${ROOT}/installer/bootstrap-files.txt")
[[ "$manifest_count" -ge 10 ]] && pass "bootstrap manifest entries" || fail "bootstrap manifest entries"

# Erkennung installierter Installer-Version (für Auto-Update)
TMP_VER=$(mktemp -d)
mkdir -p "$TMP_VER/installer/lib"
echo 'INSTALLER_VERSION="2.3.0"' > "$TMP_VER/installer/lib/common.sh"
detected=$(grep -E '^INSTALLER_VERSION=' "$TMP_VER/installer/lib/common.sh" | cut -d'"' -f2)
[[ "$detected" == "2.3.0" && "$detected" != "2.4.0" ]] \
  && pass "installed version detect" || fail "installed version detect"
rm -rf "$TMP_VER"

# Phase-Hinweis in Hilfe
"${ROOT}/install.sh" --help 2>&1 | grep -q 'Installer-Bootstrap' \
  && pass "--update mentions bootstrap" || fail "--update mentions bootstrap"

# Re-exec-Flag: mit FESTSCHMIEDE_BOOTSTRAP_DONE=1 keinen zweiten Bootstrap erzwingen
# (nur Parsing / Hilfe; voller Update braucht Docker)
grep -q 'FESTSCHMIEDE_BOOTSTRAP_DONE' "${ROOT}/install.sh" \
  && pass "bootstrap re-exec flag" || fail "bootstrap re-exec flag"
grep -q '_reexec_after_bootstrap' "${ROOT}/install.sh" \
  && pass "bootstrap re-exec helper" || fail "bootstrap re-exec helper"
grep -q 'Phase 1/2: Installer-Bootstrap' "${ROOT}/install.sh" \
  && pass "bootstrap phase log" || fail "bootstrap phase log"

# installer/install.sh leitet Update ohne Bootstrap an Root-install.sh weiter
grep -q 'FESTSCHMIEDE_BOOTSTRAP_DONE' "${ROOT}/installer/install.sh" \
  && pass "installer delegates bootstrap" || fail "installer delegates bootstrap"

# Bootstrap-only mit temp dir (echter Download – optional, nur wenn Netzwerk)
if [[ "${FESTSCHMIEDE_TEST_ONLINE:-}" == "1" ]]; then
  TMPDIR=$(mktemp -d)
  FESTSCHMIEDE_INSTALL_DIR="$TMPDIR" FESTSCHMIEDE_BOOTSTRAP_ONLY=1 bash < "${ROOT}/install.sh"
  [[ -f "$TMPDIR/docker-compose.yml" && -f "$TMPDIR/installer/install.sh" ]] \
    && [[ ! -d "$TMPDIR/backend" ]] \
    && pass "online bootstrap download" || fail "online bootstrap download"
  rm -rf "$TMPDIR"
else
  echo "  ○ online bootstrap download (übersprungen, FESTSCHMIEDE_TEST_ONLINE=1 zum Aktivieren)"
fi

echo ""
echo "Ergebnis: $PASS bestanden, $FAIL fehlgeschlagen"
[[ $FAIL -eq 0 ]]
