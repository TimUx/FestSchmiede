#!/usr/bin/env bash
# Setzt die Release-Version an allen Stellen, die Installer, Images und Doku als Standard verwenden.
# Vor dem Erstellen eines Release-Tags ausführen und committen: scripts/set-release-version.sh 2.7.5
# installer/tests/bootstrap.test.sh prüft, dass alle Stellen übereinstimmen.
set -euo pipefail

version="${1:-}"
version="${version#v}"
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Verwendung: $0 <Version, z. B. 2.7.5>" >&2
  exit 1
fi

cd "$(dirname "${BASH_SOURCE[0]}")/.."
semver='[0-9]+\.[0-9]+\.[0-9]+'

for package in backend frontend; do
  npm pkg set "version=${version}" --prefix "$package"
  # Nur die beiden Einträge des Projekts selbst im Lockfile (Kopf und Paket "").
  sed -i -E "1,10s/^( +\"version\": \")${semver}\"/\1${version}\"/" "${package}/package-lock.json"
done

sed -i -E "s/^INSTALLER_VERSION=\"${semver}\"/INSTALLER_VERSION=\"${version}\"/" installer/lib/common.sh
sed -i -E "s/(CFG\[IMAGE_TAG\]:-v)${semver}/\1${version}/" installer/lib/config.sh
sed -i -E "s/(\\$\{IMAGE_TAG:-v)${semver}/\1${version}/" docker-compose.yml docker-stack.yml
sed -i -E "s/^IMAGE_TAG=v${semver}/IMAGE_TAG=v${version}/" .env.example
sed -i -E \
  -e "s/(FESTSCHMIEDE_VERSION:-)${semver}/\1${version}/" \
  -e "s/(Release-Tag \(Standard: )${semver}/\1${version}/" install.sh
sed -i -E "s#(TimUx/FestSchmiede/v)${semver}(/install\.sh)#\1${version}\2#g" \
  install.sh README.md installer/README.md docs/INSTALLATION.md
sed -i -E "s/^(> \*\*Version )${semver}/\1${version}/" docs/INSTALLATION.md
sed -i -E "s#(ghcr\.io/timux/festschmiede/(backend|frontend):v)${semver}#\1${version}#g" docs/ADMIN_GUIDE.md

# Mehrere der geänderten Dateien gehören zum Online-Bootstrap; ohne neue Prüfsummen bricht er ab.
bash scripts/update-bootstrap-checksums.sh

echo "Release-Version auf ${version} gesetzt."
