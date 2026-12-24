#!/usr/bin/env bash
# Lance AvelBraz sur macOS et Linux. A placer à la racine du dépôt GribDL.
# Usage : ./lancer_avelbraz.sh        (autre port : PORT=3001 ./lancer_avelbraz.sh)
set -euo pipefail
cd "$(dirname "$0")"

# Vite 8 exige Node ^20.19 ou >= 22.12
if ! command -v node >/dev/null 2>&1 || ! node -e '
  const [a, b] = process.versions.node.split(".").map(Number);
  process.exit((a === 20 && b >= 19) || (a === 22 && b >= 12) || a > 22 ? 0 : 1)'; then
  echo "Node.js 22.12 ou plus récent est requis : https://nodejs.org" >&2
  exit 1
fi

# Corrige le conflit esbuild / Vite 8 qui fait échouer "npm install"
if grep -q '"esbuild": "\^0\.25' package.json; then
  npm pkg set 'devDependencies.esbuild=^0.28.0'
  rm -rf node_modules package-lock.json
fi

if [ ! -x node_modules/.bin/vite ] || [ ! -x node_modules/.bin/esbuild ]; then
  echo "Installation des dépendances..."
  npm install --no-audit --no-fund
fi

echo "Compilation..."
npx vite build
npx esbuild server.ts --bundle --platform=node --format=esm --packages=external --outfile=dist/server.mjs

export PORT="${PORT:-3000}"
URL="http://localhost:$PORT"

NODE_ENV=production node dist/server.mjs &
SERVER=$!
trap 'kill "$SERVER" 2>/dev/null || true' EXIT
trap 'exit 130' INT TERM

# Ouvre le navigateur une fois le serveur prêt
for _ in $(seq 1 30); do
  sleep 0.5
  kill -0 "$SERVER" 2>/dev/null || { echo "Le serveur n'a pas démarré (port $PORT occupé ?)" >&2; exit 1; }
  if node -e "fetch('$URL/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"; then
    if [ "$(uname)" = "Darwin" ]; then
      open "$URL"
    elif command -v xdg-open >/dev/null 2>&1; then
      xdg-open "$URL" >/dev/null 2>&1 || true
    fi
    break
  fi
done

echo "AvelBraz : $URL   (Ctrl+C pour quitter)"
wait "$SERVER"
