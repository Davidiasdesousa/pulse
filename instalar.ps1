$ErrorActionPreference = "Stop"
Write-Host "Instalando Pulso..." -ForegroundColor Cyan
npm install
npm run build
Write-Host "Pronto! Suba o Postgres (docker compose -f docker-compose.dev.yml up -d), defina `$env:DATABASE_URL = 'postgres://pulso:pulso@127.0.0.1:5434/pulso' e inicie com: npm start (http://127.0.0.1:4320)" -ForegroundColor Green
