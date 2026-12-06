# Pulso SaaS multi-tenant: design (Rota B)

- **Data:** 05/12/2026
- **Status:** aprovado pelo Davi em 05/12/2026 (execução subagent-driven). Revisão 2 no mesmo dia: Coolify na VPS, marca Bio Leitura e VPS com 8 GB
- **Plano:** [BACKLOG](../../saas/BACKLOG.md) (todos os marcos) e [plano detalhado M0+M1](../plans/2026-12-05-pulso-saas-m0-m1.md)
- **Dúvidas adiadas:** [DUVIDAS](../../saas/DUVIDAS.md). Cada uma tem um padrão assumido, e a execução segue com ele até haver resposta.

## 1. Objetivo

Transformar este fork do Pulso num SaaS hospedado e vendido por assinatura **com a marca Bio Leitura** (D21). Ele começa numa VPS (Hostinger KVM 2: 2 vCPU, 8 GB de RAM, 100 GB NVMe, já com **Coolify**) e consegue ganhar um segundo servidor sem mudar o código.

### Critérios de sucesso (verificáveis)

1. **Fora do processo:** o banco é Postgres e a API não guarda estado em memória nem em disco local. Duas instâncias da API no mesmo banco funcionam juntas (prova no compose de dev e no staging), e um deploy de produção pelo Coolify (rolling com healthcheck) no meio de um teste de carga dá **0 respostas 5xx**.
2. **Isolamento:** uma suíte automatizada cross-tenant cobre **100% das rotas** de `/api/admin`, `/api/v1`, `/api/platform` e das rotas públicas por token, com 0 vazamentos.
3. **Ciclo comercial sem intervenção manual:** cadastro, trial, cobrança no Asaas e modo somente leitura quando a conta fica inadimplente.
4. **Superadmin:** gerencia contas, planos, assinaturas, recursos e limites por conta, com 2FA (TOTP) e auditoria.
5. **WhatsApp:** Evolution API central, com uma instância provisionada por clínica e o QR na tela da clínica.
6. **Worker:** tarefas assíncronas numa fila durável que sobrevive a restart e faz retentativa.
7. **Backup:** agendado pelo Coolify para o object storage, com restauração testada. RPO ≤ 1 h, RTO ≤ 4 h. PITR com WAL-G (RPO de minutos) fica para o M12.
8. **Carga:** 50 clínicas simuladas no KVM 2, com p95 < 500 ms nas rotas principais e 0 erros.

## 2. Ponto de partida (medido no código em 05/12/2026)

| Aspecto | Hoje |
|---|---|
| Servidor | Express 5, `.mjs`, ~22 mil linhas em `server/` |
| Banco | `node:sqlite` **síncrono**. São **720** chamadas `db.prepare/db.exec` no banco principal em 21 arquivos (794 contando as 74 do `datasus.mjs`; medido por `scripts/db-calls-report.mjs`, que conta também as chamadas quebradas em duas linhas), mais **123** dentro de `scripts/run-tests.mjs` |
| Testes | `npm test` roda `scripts/run-tests.mjs` (47 testes). Linha de base em 05/12: **42 passam, 5 falham** (4 por falta da base DATASUS indexada, 1 com 404 em "Demo por função") |
| Tenancy | `clinic_id` em todas as tabelas da clínica. `clinic_members(user_id, clinic_id, role, accesses)`. `resolveClinicForUser` só aceita clínicas do usuário. Modo Agência cria e clona clínicas |
| Dialeto SQLite em uso | `INSERT OR IGNORE` (9), `INSERT OR REPLACE` (5), `MAX(a, ?)` escalar (2), `datetime()/date()` (3), `json_extract` (1), aliases camelCase (4), `LIKE` (31), `GROUP BY` (7), `ORDER BY` (126), `PRAGMA` (14), `AUTOINCREMENT` (1) |
| Estado em memória | buckets do rate limit (`auth.mjs:42`), `turns`/`lastAway` da IA (`ai.mjs:248`), `viewers` (`atendimento.mjs:88`), sessões Baileys (`whatsapp.mjs:136`) |
| Tarefas em segundo plano | Nenhuma fila. Debounce da IA com `setTimeout` e webhooks entregues inline (`Promise.all`) |
| Arquivos | Disco em `data/` (exames, anexos, mídia do site, mídia e sessões do WhatsApp) |
| DATASUS | `data/sus.sqlite` separado, dado público de referência, sincronizado manualmente |
| Global por instalação | `PULSO_PUBLIC_URL`/`pulso_config.origem_publica`, código de instalação, `/setup` só para a primeira conta (e o dono entra em todas as clínicas) |
| E-mail | Não existe. A senha é redefinida por CLI (`scripts/usuario.mjs`) |
| WhatsApp | Provedores `baileys`, `meta`, `evolution`, `zapi`, `uazapi` e `waha`, todos configurados pela própria clínica (URL, chave) |

## 3. Decisões

| # | Decisão | Por quê | Custo se estiver errada |
|---|---|---|---|
| D1 | **Postgres 17 + `pg` (node-postgres), SQL cru, sem ORM** | O código já é SQL cru. Um ORM seria reescrever tudo | Baixo: dá para adotar um query builder depois, aos poucos |
| D2 | **Migração em duas etapas:** (M1) camada de dados **assíncrona sobre o SQLite**, mantendo o comportamento; (M2) troca do driver para Postgres | Separa o risco de "virar async" do risco de "trocar o dialeto", e os testes ficam verdes a cada passo | Médio: um passo a mais, mas cada um é reversível |
| D3 | **Interface única `Db`** (§4.1) com parâmetros posicionais `?`. O adaptador Postgres traduz para `$n` | Um só ponto de troca, e os módulos não sabem qual é o banco | Baixo |
| D4 | **Tipos 1:1 na migração:** ids `TEXT`, datas ISO em `TEXT`, flags `INTEGER`, JSON em `TEXT` | Zero mudança de semântica no M2. Endurecer os tipos (timestamptz, boolean, jsonb) fica como dívida registrada para depois do go-live | Baixo: dá para migrar coluna a coluna depois |
| D5 | **Migrações versionadas** em `server/migrations/<AAAAMMDDTHHMM>_<nome>.sql`, com runner `server/migrate.mjs` (tabela `schema_migrations` + advisory lock). Regra **expand/contract**: nenhuma migração quebra a versão anterior da API | O prefixo com timestamp evita conflito entre trilhas paralelas. O expand/contract permite deploy sem queda | Baixo |
| D6 | **DATASUS continua em SQLite somente leitura** (`sus.sqlite`) até existir um segundo servidor. O worker é o único que escreve | É dado público de referência, pesado e lido o tempo todo. Migrá-lo não traz nada agora | Médio: no scale-out o arquivo é distribuído pelo object storage (tarefa M12-T1) |
| D7 | **Fila pg-boss** (no próprio Postgres, sem Redis), com processo **worker** separado (`server/worker.mjs`) | Uma peça a menos. É durável e transacional com os dados | Baixo: dá para trocar por BullMQ e Redis se o volume pedir |
| D8 | **Estado compartilhado no Postgres:** rate limit, ticket de debounce da IA, presença (viewers), último aviso de ausência | A API fica sem estado, e N réplicas funcionam | Baixo |
| D9 | **Arquivos em object storage S3-compatível** via `server/storage/`, com driver `local` para dev e testes. Bucket **privado**, e o download passa pela API com checagem de acesso | Dado de saúde nunca fica público, e as réplicas não dependem de disco | Baixo |
| D10 | **WhatsApp com Evolution API v2 central**, gerenciada pela plataforma, no novo provedor `evolution_managed`. O Baileys in-process fica **desligado no SaaS** (flag) e a API oficial da Meta continua disponível | O WhatsApp sai do processo da API. O Evolution é multi-instância e gratuito (no WAHA, multi-sessão é pago) | Médio: a interface do cliente isola o gateway, então dá para trocar por WAHA |
| D11 | **Conta (`accounts`) com 1 ou mais clínicas.** A cobrança é por conta, e o plano define recursos e limites (inclusive número de clínicas). O superadmin pode sobrescrever recursos e limites de uma conta | Combina com o Modo Agência que já existe | Médio: cobrar por clínica = plano com `clinics: 1` |
| D12 | **Superadmin separado dos membros de clínica:** tabela `platform_admins`, rotas `/api/platform/*`, UI `/superadmin`, **TOTP obrigatório**, impersonação de suporte auditada e **sem dado clínico** | Separa os papéis, e o suporte não enxerga prontuário (LGPD) | Baixo |
| D13 | **Cobrança no Asaas** (mesmo padrão do Bio Leitura). Webhook idempotente (`billing_events`), checagem de direitos que **nega quando dá erro** (fail-closed) e **modo somente leitura** na inadimplência, em vez de bloqueio total | A clínica nunca perde acesso ao prontuário (obrigação legal dela), mas para de operar | Baixo |
| D14 | **Domínios:** `app.<raiz>` é o painel e a API; `<slug>.<raiz>` é o site da clínica (certificado wildcard no Traefik do Coolify, por DNS challenge); domínio próprio entra por CNAME. Para o domínio próprio, o worker grava um arquivo de **configuração dinâmica do Traefik** (`/data/coolify/proxy/dynamic/bioleitura-dominios.yaml`) com um router por domínio ativo, e o Traefik emite o certificado por HTTP challenge, sem redeploy. `publicOriginFor(clinic)` substitui a origem global | Cada clínica tem seu endereço, e os links do paciente apontam para ele. O Traefik do Coolify recarrega a configuração dinâmica sozinho | Médio: se a configuração dinâmica falhar, a alternativa é trocar o proxy do Coolify para Caddy e usar TLS on-demand |
| D15 | **Infra no Coolify** (que já está na VPS): `api` e `worker` são duas aplicações do tipo *Docker Image* com a **mesma imagem** (publicada no GHCR pelo CI) e `PULSO_ROLE=api\|worker`. O Postgres 17 é um recurso de banco do Coolify, com backup agendado para S3. O Evolution API é um serviço do Coolify. As migrações rodam no *pre-deployment command* (`PULSO_ROLE=migrate`). Rolling update com healthcheck em `/api/ready`. Staging é um *environment* do mesmo projeto no Coolify | Aproveita o que já está instalado: proxy, TLS, deploy sem queda, backups e ambientes. O build fica no CI, para não pesar nos 2 vCPU da VPS | Médio: se o Coolify limitar algo, o compose é portável para Swarm |
| D16 | **Isolamento:** filtro por `clinic_id` na aplicação **mais uma suíte cross-tenant automática desde o M2**. RLS do Postgres é endurecimento opcional (M10) | O RLS custa caro com tantas consultas legítimas entre clínicas (rotas por token, worker, superadmin) | Médio |
| D17 | **Fork só SaaS:** o SQLite do banco principal sai no fim do M2. Correções do upstream (matheusmongarde/pulse) entram por cherry-pick manual | Manter os dois modos dobra o custo de teste | Médio: perde-se o `git merge` direto do upstream |
| D18 | **E-mail transacional por SMTP genérico** (nodemailer), com um driver `outbox` em dev e testes que grava numa tabela | Cadastro, verificação, redefinição de senha e avisos de cobrança precisam de e-mail | Baixo |
| D19 | **Observabilidade mínima:** logs JSON (pino, que já é dependência), `/api/health` (liveness), `/api/ready` (Postgres e fila), monitor externo, falhas da fila visíveis no superadmin | É o suficiente para operar o piloto | Baixo |
| D21 | **Marca Bio Leitura:** nome "Bio Leitura", logo `bio_leitura/public/logo.png` e ícone `bio_leitura/src/app/favicon.ico`, aplicados na UI, nos textos para o paciente e nas páginas públicas. Identificadores internos (`PULSO_*`, nome do pacote, prefixos de chave, cookies) não mudam. O mascote Pulsinho sai | Decisão do Davi (Q2). O MIT cobre o código, não a marca "Pulso" | Baixo |
| D20 | **Corridas de check-then-write** (checar e depois gravar), que eram atômicas por acaso no SQLite síncrono, passam a usar `db.tx` (M1) e, no Postgres, trava por recurso (`pg_advisory_xact_lock`) ou restrição única (M2) | Com async e N réplicas, o agendamento duplo volta a ser possível | Alto se for ignorado: o paciente agenda em horário ocupado |

## 4. Arquitetura alvo

```
                   Internet
                      │
             ┌────────▼────────────┐   TLS: app.<raiz>, *.<raiz> (DNS challenge Cloudflare),
             │ Traefik (Coolify)   │   domínios próprios (config dinâmica gravada pelo worker)
             └───┬─────────────┬───┘
                 │             │   (no rolling update, a nova sobe antes da antiga sair)
        ┌────────▼───┐ ┌───────▼────┐
        │ api (atual)│ │ api (nova) │   Express 5 + SPA (dist/), sem estado
        └─────┬──────┘ └─────┬──────┘
              │   enfileira   │
              ▼               ▼
        ┌──────────────────────────┐        ┌──────────────────┐
        │      Postgres 17         │◄───────│  worker (pg-boss)│ webhooks, IA, WhatsApp,
        │  pulso (app + pgboss)    │        └───┬──────────────┘ DATASUS, cobrança, limpeza
        │  evolution (db separado) │            │
        └──────────┬───────────────┘            │ HTTP
                   │ backup Coolify (pg_dump)    ▼
                   ▼                     ┌──────────────────┐
        ┌──────────────────────┐         │ Evolution API v2 │◄── webhook ──► api
        │ Object storage (S3)  │◄────────┤ (1 instância por │
        │ arquivos + backups   │         │  clínica)        │
        └──────────────────────┘         └──────────────────┘
```

### 4.1 Interface `Db` (`server/data/db.mjs`)

```js
/**
 * @typedef {Record<string, any>} Row
 * @typedef {Object} Db
 * @property {'sqlite'|'postgres'} dialect
 * @property {(sql: string, params?: any[]) => Promise<Row|undefined>} one
 * @property {(sql: string, params?: any[]) => Promise<Row[]>} all
 * @property {(sql: string, params?: any[]) => Promise<{changes: number}>} run
 * @property {(sql: string) => Promise<void>} script      // vários comandos, sem parâmetros
 * @property {<T>(fn: (tx: Db) => Promise<T>) => Promise<T>} tx  // tx aninhada = SAVEPOINT
 * @property {() => Promise<void>} close
 */
```

- `wrapSqlite(raw: DatabaseSync): Db` no M1. Enquanto o M1 durar, ele também expõe `prepare`/`exec` síncronos (passthrough legado), que somem na tarefa M1-T9. Uma trava assíncrona garante que, com uma `tx` aberta, as consultas de fora dela esperam.
- **Semântica de transação (vale para os dois adaptadores):** dentro do callback de `tx`, chamadas ao `db` **externo** feitas no mesmo contexto assíncrono (`AsyncLocalStorage`) **entram na transação**. Assim, helpers que recebem `db` funcionam dentro de transações sem deadlock. Chamadas de outros contextos (outras requisições) esperam (SQLite) ou usam outra conexão do pool (Postgres). `tx` aninhada (`tx.tx(fn)` ou `db.tx(fn)` dentro de uma tx aberta) vira `SAVEPOINT sp_n`: `fn` resolve → `RELEASE`; `fn` lança → `ROLLBACK TO` + `RELEASE` e relança, e a tx pai segue utilizável. `fn` recebe um handle próprio, válido só enquanto o savepoint está aberto (depois, `tx ja encerrada`); o `db` externo dentro de `fn` entra no savepoint. Regras precisas (valem também para o adaptador Postgres, um client por tx): (1) um contexto só está vivo se ele e todos os ancestrais estão abertos; quando a tx de topo termina, filhos ainda em andamento são cancelados (qualquer operação posterior rejeita `tx ja encerrada`, sem emitir SQL) e o topo não espera por eles; (2) o store do ALS só vale em `handle.tx(...)` se estiver vivo e descender do handle chamado, senão o savepoint aninha sob o ctx do handle; um store já encerrado resolve para o ancestral vivo mais próximo (o `db` externo entra na tx pai em vez de travar); (3) irmãos concorrentes no mesmo pai são serializados (FIFO por pai) e, enquanto um savepoint filho está aberto, operações diretas do pai (handle ou `db` externo cujo contexto resolve para o pai) esperam o filho acabar, para que o `ROLLBACK TO` do filho não desfaça escritas do pai; operações vindas de dentro do filho ou de seus descendentes (inclusive pelo handle de um ancestral) rodam direto no filho; (4) só há fila no contexto quando existe um filho ativo ou operação já enfileirada, caso contrário a operação começa na hora (uma operação sem `await` no fim do callback ainda entra antes do `COMMIT`); (5) se o pai termina (`COMMIT`/`RELEASE`) com um filho ainda ativo, nunca aguardado, o adaptador desfaz o filho (`ROLLBACK TO` + `RELEASE` do savepoint dele, junto com os descendentes) antes de confirmar, e as operações posteriores do filho rejeitam `tx ja encerrada`; uma chamada ao `db` externo vinda da continuação de um filho cancelado, sem tx viva, segue o caminho normal (autocommit com trava), embora a promessa do filho rejeite `tx ja encerrada`; se ainda houver um ancestral vivo (por exemplo, um neto cancelado com o topo vivo), ela grava nesse ancestral (regra 2). Falha no SQL de controle de um savepoint (`ROLLBACK TO`/`RELEASE`, inclusive ao desfazer um filho cancelado) marca a tx de topo como falha: o `COMMIT` vira `ROLLBACK` e a tx rejeita. **Deadlock conhecido (consequência de (3)):** dentro de um savepoint, não aguarde uma promessa cuja operação no banco é emitida no contexto do pai (ou de um irmão já terminado) depois que o savepoint abriu, pois ela espera o filho acabar e o filho espera por ela. Emita a operação antes de abrir o filho ou de dentro dele (`const r = await tx.one(sql); await tx.tx(...)`, e não `const p = delay().then(() => tx.one(sql)); await tx.tx(async () => { await p; })`).
- `createPgDb(url: string, opts?: {max?: number}): Db` no M2 (`server/data/pg.mjs`). Usa pool (sem trava global), traduz `?` para `$n` (ignorando `?` dentro de aspas simples, aspas duplas e comentários), converte `int8` e `numeric` em `Number` (parsers do pool, sem mexer no `pg.types` global) e faz cada `tx` num client dedicado. Diferença do SQLite: no Postgres qualquer erro de SQL aborta a transação; um erro dentro de um savepoint que lança é recuperado pelo `ROLLBACK TO`, mas um erro capturado e ignorado direto no topo deixa a tx abortada (as operações seguintes rejeitam com `25P02` e o `COMMIT` vira `ROLLBACK`, e a tx rejeita). Para tolerar um erro esperado, rode a consulta num savepoint.

### 4.2 Processos

A imagem é uma só. O ponto de entrada `server/entry.mjs` escolhe o papel por `PULSO_ROLE`.

| Processo | `PULSO_ROLE` | Instâncias | Responsabilidade |
|---|---|---|---|
| api | `api` (padrão) | 1 em produção (rolling), 2 na prova de API sem estado | HTTP, SPA, enfileira jobs. Nunca roda job demorado |
| worker | `worker` | 1 | Consome as filas do pg-boss e os crons, e grava a config dinâmica do Traefik |
| migrate | `migrate` | pre-deployment command do Coolify | Aplica migrações antes do rollout |

### 4.3 Filas (pg-boss)

| Fila | Origem | Política |
|---|---|---|
| `webhook.deliver` | eventos da clínica | 5 tentativas, backoff exponencial, registro em `webhook_logs` |
| `ai.reply` | mensagem recebida | `startAfter = debounceSec`, descartada se `wa_contacts.ai_ticket` mudou |
| `wa.inbound` | webhook do Evolution e da Meta | a API responde 200 na hora e o worker processa (IA, distribuição, mídia) |
| `wa.send` | envios | limite por instância (1 msg/s), 3 tentativas |
| `sus.sync` | botão no Radar SUS e cron mensal | 1 por vez (`singletonKey`) |
| `billing.*` | crons diários | trial vencendo, carência, reconciliação com o Asaas |
| `tenant.export` / `tenant.purge` | owner, superadmin, offboarding | o purge sempre tem dry-run e auditoria |
| `housekeeping` | cron diário | sessões, `rate_limits`, viewers, `webhook_logs` > 90 dias |

## 5. Modelo de dados novo

| Tabela | Campos principais | Marco |
|---|---|---|
| `schema_migrations` | `id TEXT PK`, `applied_at` | M2 |
| `rate_limits` | `key TEXT PK`, `window_start`, `count` | M3 |
| `conversation_viewers` | `(contact_id, user_id) PK`, `seen_at` | M3 |
| `wa_contacts` + colunas | `ai_ticket INTEGER`, `last_away_at TEXT` | M3 |
| `accounts` | `id`, `name`, `owner_user_id`, `status` (`trial`/`active`/`overdue`/`read_only`/`suspended`/`cancelled`), `plan_id`, `trial_ends_at`, `grace_until`, `asaas_customer_id`, `features_override_json`, `limits_override_json`, `created_at` | M6 |
| `clinics` + coluna | `account_id TEXT NOT NULL REFERENCES accounts(id)` | M6 |
| `platform_admins` | `user_id PK`, `role` (`owner`/`support`), `totp_secret_enc`, `totp_enabled_at` | M6 |
| `platform_audit` | `id`, `admin_user_id`, `action`, `target_type`, `target_id`, `reason`, `meta_json`, `ip`, `created_at` | M6 |
| `impersonations` | `id`, `admin_user_id`, `clinic_id`, `reason`, `started_at`, `expires_at`, `ended_at` | M6 |
| `email_outbox` | `id`, `to`, `template`, `payload_json`, `status`, `sent_at`, `error` | M6 |
| `auth_tokens` | `id`, `user_id`, `kind` (`verify_email`/`reset_password`), `token_hash`, `expires_at`, `used_at` | M6 |
| `plans` | `id`, `code`, `name`, `price_cents`, `interval`, `features_json`, `limits_json`, `active`, `public` | M7 |
| `subscriptions` | `id`, `account_id`, `plan_id`, `status`, `asaas_subscription_id`, `current_period_end`, `cancelled_at` | M7 |
| `billing_events` | `id`, `provider`, `event_id UNIQUE`, `type`, `payload_json`, `processed_at`, `error` | M7 |
| `clinic_domains` | `domain PK`, `clinic_id`, `status` (`pending`/`active`), `verification_token`, `verified_at` | M8 |

**Chaves de recurso (features)** são os módulos que já existem: `site`, `agenda`, `recepcao`, `prontuario`, `whatsapp`, `ia`, `crm`, `financeiro`, `relatorios`, `contratos`, `sus`, `agencia`, `api`.
**Limites:** `clinics`, `professionals`, `members`, `whatsapp_numbers`, `storage_mb`.

## 6. Fluxos críticos

1. **Cadastro:** `POST /api/auth/signup` (captcha + rate limit) cria `users`, `accounts(status=trial, trial_ends_at)`, `clinics(account_id)` e `clinic_members(owner)`, e manda e-mail de verificação. O primeiro acesso (`primeiro-acesso.mjs`) é reaproveitado. O `/setup` fica desligado em modo SaaS, e o primeiro superadmin é criado por CLI (`scripts/superadmin.mjs`).
2. **Direitos (entitlements):** `getEntitlements(accountId)` devolve `{status, features, limits, readOnly}`. O middleware nega quando dá erro. No modo `read_only`, ele bloqueia todo método que não seja GET, exceto `/api/auth`, `/api/admin/billing/*` e a exportação. O site público e o agendamento da clínica ficam desligados em `read_only`, `suspended` e `cancelled`.
3. **Estados da cobrança:**
   - `trial` → `active` quando chega `PAYMENT_CONFIRMED` ou `PAYMENT_RECEIVED`.
   - `active` → `overdue` quando chega `PAYMENT_OVERDUE`, com `grace_until = agora + carência`.
   - `overdue` → `read_only` pelo cron, quando a carência vence.
   - `overdue` ou `read_only` → `active` quando o pagamento é confirmado.
   - `REFUNDED` ou `CHARGEBACK` → `suspended`.
   - `SUBSCRIPTION_DELETED` → `cancelled`, que dá acesso de leitura e exportação por N dias e depois purge.
4. **Conexão do WhatsApp:** a clínica clica em "Conectar". A API cria a instância `pulso_<clinicId>` no Evolution, com o webhook `https://app.<raiz>/api/public/whatsapp/<clinicId>/webhook?token=<webhook_token>`, e mostra o QR (atualizado por polling). O `CONNECTION_UPDATE` grava o status.
5. **Deploy sem queda:** o CI testa, faz build da imagem e publica no GHCR (`ghcr.io/<owner>/bioleitura:<sha>`). Depois chama o webhook de deploy do Coolify (staging a cada push em `main`, produção a cada tag `v*`). O Coolify roda o pre-deployment `PULSO_ROLE=migrate` (só migrações expand), sobe o container novo, espera o healthcheck `/api/ready` e tira o antigo.

## 7. Segurança e LGPD

- **Papéis LGPD:** a clínica é a controladora e a plataforma é a operadora. Isso pede DPA e termos de SaaS (DUVIDAS Q16).
- **Suporte sem prontuário:** a impersonação usa acessos equivalentes a `recepcao`, com o redator clínico ativo (`createClinicalRedactor`). A sessão expira em 30 minutos, o motivo é obrigatório e o acesso aparece para o dono da clínica.
- **Chaves por clínica:** HKDF(chave mestra, `clinic_id`) para o cofre de segredos (M10).
- **Exportação total** da clínica e offboarding com retenção (M10).
- **Corridas** tratadas pela D20, com testes de concorrência explícitos.
- **Ainda vale, e não pode regredir:** scrypt, cookie HttpOnly, CSRF, net-guard nos webhooks e o redator clínico no servidor.

## 8. Fora de escopo (por enquanto)

- Importar clínicas de instalações self-hosted (DUVIDAS Q18).
- IA incluída com a chave da plataforma; continua só com a chave da clínica (DUVIDAS Q9).
- Endurecer tipos no Postgres (timestamptz/boolean/jsonb). É dívida registrada (M12-T2).
- Kubernetes. O segundo servidor (outro servidor no mesmo Coolify) está previsto no M12, mas fica fora até o go-live.
- Paleta e identidade visual completas do Bio Leitura no painel. Só nome, logo e ícone mudam (DUVIDAS Q29).
- Recursos novos de produto que não existem hoje no Pulso.

## 9. Riscos principais

| Risco | Mitigação |
|---|---|
| A conversão async introduz bugs sutis (um `await` esquecido devolve Promise em vez de linha) | Receita com portões de grep (`forEach(async`, `.prepare(` restante, `then` sem await) e testes verdes em cada grupo |
| Corrida no agendamento ou no caixa | D20 + testes de concorrência (M1-T4, M2-T5) |
| Diferenças de dialeto silenciosas (`LIKE` passa a diferenciar maiúsculas, ordem de NULL, `COUNT` como string) | Lista de verificação do M2-T3, parsers de tipo e testes |
| 8 GB divididos entre Coolify, Postgres, API, worker, Evolution e staging | Orçamento de RAM no M9a-T3, com limites por container. O Evolution é o primeiro a ir para outro servidor |
| Configuração dinâmica do Traefik do Coolify muda de formato numa atualização do Coolify | Teste de staging no M8, versão do Coolify anotada no runbook e alternativa registrada em D14 |

## 10. Premissas (padrões adotados até resposta)

Todas estão em [DUVIDAS.md](../../saas/DUVIDAS.md), com o marco em que passam a bloquear.
