#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 ]]; then
  echo "Usage: $0 /path/to/extension.vsix [code|code-insiders|path-to-cli]" >&2
  exit 2
fi
vsix=$1
editor=${2:-code}
if [[ ! -f "$vsix" ]]; then
  echo "VSIX not found: $vsix" >&2
  exit 1
fi
vsix=$(cd "$(dirname "$vsix")" && pwd)/$(basename "$vsix")
fixtures=$(cd "$(dirname "$0")/fixtures" && pwd)
profile=$(mktemp -d "${TMPDIR:-/tmp}/next-edit-acceptance.XXXXXXXX")
mkdir -p "$profile/user-data" "$profile/extensions" "$profile/workspace"
cp "$fixtures/"* "$profile/workspace/"
printf 'Acceptance profile: %s\nWorkspace: %s\n' "$profile" "$profile/workspace"
"$editor" --user-data-dir "$profile/user-data" --extensions-dir "$profile/extensions" --install-extension "$vsix"
"$editor" --user-data-dir "$profile/user-data" --extensions-dir "$profile/extensions" --new-window "$profile/workspace"
