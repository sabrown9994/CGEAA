#!/usr/bin/env bash
# Verifies the installer's cp flags preserve node_modules/.bin symlinks (AC-8).
# Extracts the real flags from cgeaa-setup (zdf/ndf copy lines) and applies them
# to a throwaway tree. No sudo, nothing written outside a mktemp dir.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SETUP="${CGEAA_SETUP_FILE:-$ROOT/cgeaa-setup}"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
fail=0

for var in zdf_src ndf_source; do
  line="$(grep -E "cp -[A-Za-z]+ \"\\\$$var\"" "$SETUP" | head -1)"
  flags="$(printf '%s' "$line" | sed -E 's/.*cp (-[A-Za-z]+) .*/\1/')"
  if [ -z "$line" ] || [ -z "$flags" ]; then echo "FAIL: no cp line for $var in $SETUP"; fail=1; continue; fi

  src="$tmp/$var/pkg"; dst="$tmp/$var/out"
  mkdir -p "$src/node_modules/tsx/dist" "$src/node_modules/.bin" "$dst"
  echo "console.log('ok')" > "$src/node_modules/tsx/dist/cli.mjs"
  ln -s ../tsx/dist/cli.mjs "$src/node_modules/.bin/tsx"
  cp $flags "$src" "$dst/"

  if [ -L "$dst/pkg/node_modules/.bin/tsx" ] && [ -f "$dst/pkg/node_modules/.bin/tsx" ]; then
    echo "PASS: $var copy ($flags) preserves .bin/tsx symlink and it resolves"
  else
    echo "FAIL: $var copy ($flags) did not preserve .bin/tsx symlink"; fail=1
  fi
done
exit $fail
