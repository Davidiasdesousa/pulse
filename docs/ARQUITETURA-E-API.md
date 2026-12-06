# Arquitetura Técnica, Bancos e API

## Stack & Princípios

- **Runtime:** Node.js `>= 22.13.0` (ESM nativo; `node:sqlite` embutido só para a base do SUS).
- **Backend:** Express `5.1.0`, CORS, geração de QR Code (`qrcode`), Pix EMVCo/CRC16 puro em JS (`server/pix.mjs`), calendário ICS RFC 5545 (`server/ics.mjs`) e assinaturas HMAC para webhooks (`server/webhooks.mjs`).
- **Frontend:** React `19.1`, TypeScript `5.8`, Vite `6.3`, `lucide-react`, fontes empacotadas localmente (`@fontsource-variable/plus-jakarta-sans` e `@fontsource/ibm-plex-mono`) e **bundle splitting** via `React.lazy` + `Suspense` em `src/App.tsx`.
- **Persistência:**
  - **Postgres 17** (`DATABASE_URL`) — dados operacionais multi-clínica (clínicas, usuários, sessões, profissionais, serviços, agendamentos, bloqueios, pacientes, prontuários SOAP, propostas, ações de recuperação, transações financeiras, chaves API e webhooks). Acesso pela interface assíncrona `Db` (`server/data/pg.mjs`, tipos em `server/data/types.mjs`), com travas por recurso em `server/data/locks.mjs`. O schema vem das migrações em `server/migrations/` (`npm run migrate`; fora de produção o boot também aplica as pendentes). `scripts/schema-esperado.json` é o retrato do schema conferido por `npm run schema:diff` e pelos testes.
  - `data/sus.sqlite` — base oficial DATASUS/SIA-SUS (competências históricas, procedimentos SIGTAP, CID-10, regras de CBO/CID, compatibilidades e municípios IBGE), em SQLite local (`server/datasus.mjs`).
- **Subir em dev:** `docker compose -f docker-compose.dev.yml up -d` (Postgres na porta 5434), `DATABASE_URL=postgres://pulso:pulso@127.0.0.1:5434/pulso npm start`.

---

## Estrutura de Pastas

```text
pulso/
├── data/                    # Base do SUS (sus.sqlite), cache DATASUS, chave local e arquivos
├── docs/                    # Documentação completa e prints reais do produto
├── public/                  # Ativos públicos (imagens clínicas, favicon)
├── scripts/
│   └── run-tests.mjs        # Suíte automatizada (10 grupos de testes E2E e unitários)
├── server/
│   ├── index.mjs            # Entrada Express 5, middlewares, montagem de rotas e SPA fallback
│   ├── db.mjs               # Helpers (ids, tokens, senhas, telefone) e backfill de vínculos
│   ├── data/                # Adaptador Postgres (pg.mjs), tipos (types.mjs) e travas (locks.mjs)
│   ├── migrations/          # Migrações SQL do schema (migrate.mjs aplica)
│   ├── seed.mjs             # Seed realista com 2 clínicas demo prontas
│   ├── auth.mjs             # Autenticação com cookie HttpOnly e proteção de rotas
│   ├── pix.mjs              # Gerador de payload BR Code EMVCo + CRC16-CCITT + QR Code
│   ├── ics.mjs              # Gerador de arquivos .ics padrão RFC 5545
│   ├── datasus.mjs          # Coletor FTP DATASUS, slice 7z seguro, parser DBF, Diff e Anti-Glosa
│   ├── webhooks.mjs         # Disparo de eventos com assinatura HMAC-SHA256 e logs
│   ├── routes-public.mjs    # API pública (Landing, slots, booking, portal paciente, TV)
│   ├── routes-admin.mjs     # API Admin (Overview, Agenda, CRM, Ficha 360, Prontuário, Propostas)
│   ├── routes-growth.mjs    # API Growth (Radar, Financeiro, Estúdio, Agência, API v1, Webhooks)
│   └── routes-sus.mjs       # API SUS (Status, Sync FTP, Diff, Busca, Validador, Simulador, IBGE)
└── src/
    ├── App.tsx              # Roteamento SPA com React.lazy + Suspense
    ├── lib/                 # Cliente API tipado (api.ts) e roteador leve (router.ts)
    ├── components/          # AdminShell, AuthGate, BookingDrawer, PatientDrawer360, OnboardingModal, PulsoLogo
    ├── pages/               # Landing, Confirm, Triage, Proposal, TvPanel e 9 páginas Admin
    └── styles/              # tokens.css, clinical.css, admin.css, crm-radar-tv.css, modules-polish.css
```

---

## Mapa de Rotas da API

### Saúde
- `GET /api/health` — status do servidor e dos bancos.

### API Pública (`server/routes-public.mjs`, montada em `/api/public`)
- `GET /clinics` · `GET /clinic` · `GET /clinic/:slug` — dados públicos da clínica.
- `GET /clinic/:slug/slots` — cálculo de horários disponíveis (respeitando expediente, agendamentos e bloqueios).
- `POST /clinic/:slug/book` — criação de agendamento com prevenção de double-booking (`409`) e geração de sinal Pix.
- `GET/POST /confirm/:token` — visualização e confirmação/reagendamento 1-clique.
- `GET/POST /triage/:token` — formulário de pré-triagem digital.
- `GET/POST /proposal/:token` — proposta de tratamento online com aceite e Pix.
- `GET /appointment/:token/ics` — download de convite de agenda `.ics`.
- `GET /tv/:slug` — estado ao vivo da fila e chamada atual para o Modo TV.

### API Admin (`server/routes-admin.mjs`, montada em `/api/admin`)
- `GET /context` · `GET /overview` — contexto da clínica ativa e métricas do Raio-X do Dia.
- `GET/POST /appointments` · `GET/PATCH/DELETE /appointments/:id` — gestão completa da agenda e bloqueios.
- `POST /appointments/:id/{status, checkin, call-tv, confirm-deposit}` — transições da Sala de Espera, chamada na TV e baixa de Pix.
- `GET/POST /patients` · `GET/PATCH/DELETE /patients/:id` · `POST /patients/:id/stage` — CRM Kanban e Ficha 360°.
- `POST /patients/:id/notes` · `PATCH/DELETE /patients/:id/notes/:noteId` — evoluções SOAP do prontuário.
- `GET /proposals` · `POST /patients/:id/proposals` · `PATCH /proposals/:id` — propostas comerciais.

### API Growth, Estúdio, Agência & API v1 (`server/routes-growth.mjs`)
- **Radar:** `GET /recovery`, `POST /recovery/actions`, `PATCH /recovery/actions/:id`.
- **Financeiro:** `GET /finance/summary`, `GET/POST /finance/transactions`, `POST /finance/pix-charge`, `POST /finance/transactions/:id/pay`, `PATCH/DELETE /finance/transactions/:id`.
- **Estúdio do Site:** `GET /studio`, `PUT/PATCH /studio/clinic`, `PUT /studio/{hours, testimonials, faqs}`, CRUD em `/studio/services` e `/studio/professionals`.
- **Modo Agência:** `GET/POST /agency/clinics`, `POST /agency/clinics/clone`, `DELETE /agency/clinics/:id`.
- **Chaves API & Webhooks:** CRUD em `/api-keys` e `/webhooks`, `POST /webhooks/:id/test`, `GET /webhooks/logs`, `GET /webhooks/:id/logs`.
- **API Externa v1 (`/api/v1/*`, autenticada por chave `pls_...`):** `GET /clinic`, `GET/POST /patients`, `GET/POST /appointments`, `POST /appointments/:id/confirm`, `GET /recovery`, `GET /finance/summary`, `POST /pix/charge`.

### API SUS / DATASUS (`server/routes-sus.mjs`, montada em `/api/sus`)
- `GET /status` · `GET /packages` · `POST /sync`
- `GET /diff` · `GET /search` · `GET /procedures/:codigo`
- `POST /validate` · `POST /simulate` · `GET /municipios`

---

## Comandos Úteis & Testes

| Comando | O que faz |
| --- | --- |
| `npm run typecheck` | Valida tipos TypeScript (`tsc --noEmit`) |
| `npm run build` | Gera bundle de produção com splitting em `dist/` |
| `npm start` | Inicia servidor Express 5 na porta `4320` (configurável via `PORT`); exige `DATABASE_URL` |
| `npm run migrate` | Aplica as migrações pendentes no Postgres de `DATABASE_URL` (em produção, antes de subir) |
| `npm run schema:diff` | Compara o schema do banco migrado com `scripts/schema-esperado.json` (`-- --gravar` regrava) |
| `npm test` | Testes unitários (`test/`) e e2e (`scripts/run-tests.mjs`); exige `PULSO_TEST_DATABASE_URL` (Postgres de manutenção, ex.: `postgres://pulso:pulso@127.0.0.1:5434/postgres`) |
| `docker build -t pulso .` | Empacota a aplicação para VPS / Dokploy |

