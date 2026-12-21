#!/usr/bin/env bash
# regression: #2008 — smoke-test onboarding twice in a disposable container.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
docker run --rm -i --network none \
  -v "$root/scripts/setup_dev.sh:/src/setup_dev.sh:ro" \
  -v "$root/.env.example:/src/.env.example:ro" \
  -w /work node:22-bookworm bash -eu <<'CONTAINER'
mkdir scripts bin api-server frontend
cp /src/setup_dev.sh scripts/
cp /src/.env.example .
export PATH="/work/bin:$PATH"

# Keep Node and npm real. Simulate the preinstalled Rust and Stellar tools.
cat > bin/rustc <<'SH'
#!/bin/bash
echo 'rustc 1.85.0'
SH
cat > bin/rustup <<'SH'
#!/bin/bash
[[ "$*" == 'target list --installed' ]] && echo wasm32-unknown-unknown
SH
cat > bin/stellar <<'SH'
#!/bin/bash
case "$*" in
  --version) echo 'CLI fixture' ;;
  'keys address dev --network standalone') cat /work/dev-address ;;
  'keys generate dev --network standalone') echo GDEV > /work/dev-address ;;
  *) exit 1 ;;
esac
SH
ln -s stellar bin/soroban
ln -s /bin/false bin/cargo
chmod +x bin/{rustc,rustup,stellar}

for app in api-server frontend; do
  echo '{"name":"fixture","version":"1.0.0","scripts":{"postinstall":"touch installed"}}' > "$app/package.json"
  npm install --offline --ignore-scripts --package-lock-only --prefix "$app"
done

bash scripts/setup_dev.sh --skip-docker --skip-build
cmp .env.example .env
test -s dev-address
test -f api-server/installed
test -f frontend/installed

echo 'LOCAL_OVERRIDE=keep' > .env
bash scripts/setup_dev.sh --skip-docker --skip-build
grep -Fxq 'LOCAL_OVERRIDE=keep' .env
CONTAINER
