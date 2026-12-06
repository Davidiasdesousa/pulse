#!/usr/bin/env bash
set -euo pipefail
echo "Instalando Pulso..."
npm install
npm run build
echo "Pronto! Suba o Postgres (docker compose -f docker-compose.dev.yml up -d), defina DATABASE_URL=postgres://pulso:pulso@127.0.0.1:5434/pulso e inicie com: npm start (http://127.0.0.1:4320)"
