#!/usr/bin/env bash
# Berechnet installer/bootstrap-files.sha256 neu. Nach jeder Änderung an einer Datei aus
# installer/bootstrap-files.txt ausführen, sonst brechen Online-Installation und --update ab.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
manifest=installer/bootstrap-files.txt
checksums=installer/bootstrap-files.sha256

mapfile -t files < <(grep -vE '^\s*(#|$)' "$manifest" | grep -vxF "$checksums")
sums="$(sha256sum -- "${files[@]}")"
printf '%s\n' "$sums" > "$checksums"

echo "Prüfsummen für ${#files[@]} Bootstrap-Dateien aktualisiert."
