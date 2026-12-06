# Backlog: Pulso SaaS multi-tenant (Rota B)

> **Fonte da verdade do andamento.** Ao retomar, leia [README.md](README.md) (protocolo de retomada) e depois a seção **Estado atual** abaixo. Não reabra decisões que estão na [spec](../superpowers/specs/2026-12-05-pulso-saas-design.md) nem no **Registro de decisões**: continue a partir da próxima tarefa liberada.

## Estado atual

| Campo | Valor |
|---|---|
| Marco atual | **M2 concluído; trilhas A (M4) e B (M7) em execução em paralelo** |
| Próxima tarefa | Trilha A: M4 → M5a/M5b · Trilha B: M7a → M7b → M8 · depois M10 e M11-T1/T2 |
| Branch de trabalho | `saas/m2` (PR empilhado sobre `saas/m1`); trilhas em worktrees `../pulse-wt/a` (`saas/m3`→`saas/m4`) e `../pulse-wt/b` (`saas/m6`→`saas/m7`) |
| Ledger do SDD | `.superpowers/sdd/<plano>/progress.md` (ignorado pelo git; se sumir, recuperar pelo `git log`) |
| Testes | exigem Postgres (`docker compose -f docker-compose.dev.yml up -d`); unit 153/153; e2e 43 passam, 4 pulados (DATASUS sem base), 0 falham |
| Última atualização | 06/12/2026, M2 concluído (Postgres, travas, isolamento, sem SQLite no banco principal) |

**Legenda:** `[ ]` pendente · `[~]` em andamento (anotar o branch) · `[x]` concluída (anotar o commit) · `[!]` bloqueada (anotar o motivo e a dúvida Q#)

**Regra de liberação:** uma tarefa está liberada quando todas as dependências (`dep:`) estão `[x]`. Tarefas com o mesmo **grupo paralelo** (`‖`) e arquivos disjuntos podem rodar ao mesmo tempo, em worktrees separadas.

---

## Mapa dos marcos

```
M0 ─► M1 ─► M2 ─┬─► M3 ─► M4 ─► M5 ──┐
                └─► M6 ─► M7 ─► M8 ───┴─► M10 ─► M9a (infra/staging) ─► M9b (produção) ─► M11 (go-live) ─► M12 (scale-out)
```

> **Infra por último (decisão do Davi, 05/12/2026):** M9a e M9b só começam depois do M10. Até lá tudo roda e é validado localmente (compose de dev com Postgres e Evolution). As validações que o plano previa "em staging" nos marcos anteriores passam para o M9a/M9b. Os nomes dos marcos não mudaram.

```
```

| Marco | Nome | Depende de | Trilha | Portão de revisão |
|---|---|---|---|---|
| M0 | Fundação (testes verdes, CI, relatório) | n/a | n/a | testes 0 falhas + CI verde |
| M1 | Camada de dados assíncrona sobre SQLite | M0 | n/a | ver plano detalhado, M1-T10 |
| M2 | Postgres + migrações + suíte de isolamento | M1 | n/a | 0 falhas em PG + isolamento verde + `/code-review high` |
| M3 | Worker, fila e API sem estado | M2 | A | 2 APIs + worker: testes verdes |
| M4 | Arquivos em object storage | M3 | A | nenhum `fs.writeFile` de dado de clínica |
| M5 | WhatsApp gerenciado (Evolution) | M3, M4 | A | conexão real por QR + envio e recebimento e2e |
| M6 | Contas, cadastro, e-mail e superadmin | M2 | B | `/security-review` + isolamento |
| M7 | Planos e cobrança (Asaas) | M6 | B | máquina de estados 100% testada + `/security-review` |
| M8 | Domínios e links públicos por clínica | M6-T3 | B | testes locais (o certificado em staging fica para a M9a-T4) |
| M9a | Infra base e staging | M10 | C | stack sobe em staging |
| M9b | Produção: backup, CI/CD, carga | M9a | C | restauração testada + k6 + deploy sem queda |
| M10 | Segurança e LGPD multi-tenant | M5, M7, M8 | n/a | `/security-review` + isolamento 100% |
| M11 | Go-live (piloto) | M10, M9b | n/a | checklist go/no-go |
| M12 | Scale-out (2º servidor) e dívidas | M11 | n/a | por gatilho (ver spec §3 D6) |

### Portões aplicados em todo marco

1. Todas as tarefas do marco estão `[x]`.
2. `npm test` com 0 falhas (a partir do M2, contra Postgres) e `npm run typecheck` verde.
3. A partir da M2-T5, a suíte de isolamento está verde, e toda rota nova está coberta ou na allowlist com motivo.
4. `/code-review high` sobre o diff do marco, com os achados confirmados corrigidos.
5. `/security-review` nos marcos M6, M7, M8, M9b e M10.
6. PR `saas/<marco>` → `main` aberto, sem assinatura do Claude, e o marco marcado aqui.

### Regras para trabalho em paralelo (sub-agentes)

- Uma worktree por tarefa paralela (`superpowers:using-git-worktrees`), a partir do branch do marco.
- **Arquivos são de uma tarefa só.** Pontos de conflito conhecidos e como evitar:
  - `server/index.mjs`: cada trilha monta seus routers num bloco comentado próprio (`// [trilha A] ...`) e não mexe nos blocos das outras.
  - Migrações: o nome tem timestamp (`AAAAMMDDTHHMM_nome.sql`), então nunca há colisão de número.
  - `src/App.tsx`: rotas novas só em linhas novas. Clientes de API novos ficam em arquivos próprios (`src/lib/api-platform.ts`, `src/lib/api-billing.ts`, …), e não em `src/lib/api.ts`.
- A integração é sequencial: merge de um, testes, merge do próximo.
- Brief do sub-agente: ver o modelo em [README.md](README.md#modelo-de-brief-para-sub-agente).

---

## M0: Fundação

Plano detalhado: [2026-12-05-pulso-saas-m0-m1.md](../superpowers/plans/2026-12-05-pulso-saas-m0-m1.md)

- [x] **M0-T1:** (`530e29a`) triar as 5 falhas da linha de base. DATASUS vira SKIP sem base; o 404 da "Demo por função" é investigado e corrigido. Aceite: `npm test` com `0 falhou`.
- [x] **M0-T2:** (`f4e770b`) `node:test` em `test/`, scripts `test:unit`/`test:e2e`/`test` e CI no GitHub Actions. dep: M0-T1. Aceite: CI verde no push.
- [x] **M0-T3:** (`89a3dac`, `cf7751f`) `scripts/db-calls-report.mjs` + allowlist. dep: M0-T2. Aceite: o relatório lista as chamadas (resultado real: 794, sendo 720 no banco principal).
- [x] **M0-T4:** (`30cb638`) marca Bio Leitura (spec D21): nome, logo e ícone na UI, no `index.html`, nas páginas públicas e nos textos que chegam ao paciente; o Pulsinho sai. dep: M0-T2. Aceite: `grep -rn "Pulso\b" src index.html public/*.html` mostra só identificadores internos justificados no relatório, e o typecheck e os testes estão verdes.
- [x] **M0-REV:** portão do marco (unit 6/6, e2e 43 passam, 4 pulados, 0 falhas, typecheck ok; a revisão do branch vai junto com a M1-T10; PR aguardando autorização de push).

## M1: Camada de dados assíncrona (SQLite)

Plano detalhado: [2026-12-05-pulso-saas-m0-m1.md](../superpowers/plans/2026-12-05-pulso-saas-m0-m1.md)

- [x] **M1-T1:** (`1f0c008` `ef95115` `f3c3790`) adaptador `wrapSqlite` + testes (tx, trava, repasse). dep: M0-REV
- [x] **M1-T2:** (`e0d7416`) `createApp` usa o `Db` embrulhado. dep: M1-T1
- [x] **M1-T3:** (`b1b86b4` `577fd17`) núcleo 1: audit, webhooks, ia-custos, problemas.touch, tvChaveDe, backfill. dep: M1-T2
- [x] **M1-T1b:** (`809a43e` `82ef797` `6ce2162` `5bf3cac`) `tx` aninhada vira SAVEPOINT (SAVEPOINT/RELEASE/ROLLBACK TO), pelo handle e pelo `db` externo no contexto da tx. Atualiza spec §4.1 e testes. dep: M1-T3
- [x] **M1-T4:** (`fdfaee2` `6b732ab`) núcleo 2: `auth.mjs` + setup atômico + teste de acesso negado. dep: M1-T1b
- [x] **M1-T5:** (`666508e` `8295ee0` `0d90da8`) núcleo 3: helpers de agenda e crescimento + reserva atômica + teste de corrida. dep: M1-T4
- [x] **M1-T6.G1** (`f917ba4` `5cd4746`, merge `6a002ce`) ‖ routes-admin + sus-clinica. dep: M1-T5
- [x] **M1-T6.G2** (`1ad4e4e` `9ea8982` `2f2c5c1` `d256e20`, merge `bc5acd9`) ‖ routes-growth. dep: M1-T5 Inclui: o BEGIN/COMMIT legado do clone de clínica (perto de `routes-growth.mjs:2223`/`2463`, com `await addClinicMember` dentro) vira `await db.tx(async tx => …)` passando `tx`. E em `POST /agency/clinics` e `/clone`, a escolha do slug (`ensureUniqueSlug`) e o `INSERT INTO clinics` ficam no mesmo `db.tx`.
- [x] **M1-T6.G3** (`6a00d8a`, merge `fb109cb`) ‖ routes-public + demo-day + seed + boot do index. dep: M1-T5 Inclui: no reagendamento, reler `status`/`notes` da consulta com `tx` dentro da transação (hoje um cancelamento concorrente pode ser revivido; pré-existente). Recusar com 409 se a consulta foi cancelada nesse meio-tempo.
- [x] **M1-T6.G4** (`11002db` `d4a2e4c` `6ed715b`, merge `6e15bd8`) ‖ fila + problemas + midia + teste de pagamento duplo. dep: M1-T5
- [x] **M1-T6.G5** (`1861b4c` `817104b` `8972e0b`, merge `406c2ee`) ‖ routes-gestao + primeiro-acesso. dep: M1-T5
- [x] **M1-T6.G6** (`4a1009c` `1d705ce`, merge `34e7214`) ‖ whatsapp + atendimento + routes-whatsapp + ai. dep: M1-T5
- [x] **M1-T6.INT:** (`31cc722`..`7dee2b1`) integração dos grupos. dep: todos os M1-T6.G*. (1) Fronteira: `buildClinicSusRadar` vira async (a versão síncrona sai) e `routes-sus.mjs` aguarda; `fila.mjs` usa `await ai.lerSettings`/`ai.lerProviderModel` e `scripts/run-tests.mjs` usa `await ai.salvarSettings`/`ai.salvarProviderConfig`; os gêmeos síncronos (`getSettings`, `getProviderModel`, `saveSettings`, `saveProviderConfig`) saem. (2) `scripts/db-calls-allowlist.json` recebe os `ensure*` restantes com motivo `"ensure* ate M1-T9"`. (3) Pendências menores das revisões: checagem "já populado" do `seed.mjs` dentro da tx; `PUT /acessos/:userId/senha` só calcula o scrypt depois da checagem de permissão; `PATCH /patients/:id` relê `stage`/`stage_history_json` dentro da tx (ou só grava se `body.stage`); indentação do find-or-create em `routes-admin.mjs` (~1498-1527); `src/pages/ConfirmPage.tsx` trata `code === "ALREADY_CANCELLED"` no 409 do reagendamento (recarrega a consulta e mostra a mensagem certa). Opcional: teste de corrida do `/contracts/:id/bill`.
- [x] **M1-T7:** (`80557c5`) testes e scripts no formato `Db`. dep: todos os M1-T6.*
- [x] **M1-T8:** (`6c1fa2c`) `docs/saas/estado-em-memoria.md`. ‖ pode rodar junto com a M1-T6
- [x] **M1-T9:** (`d8ed7ed`) remover o repasse legado; `ensure*` recebem `db.raw`. dep: M1-T7
- [ ] **M1-T10:** revisão do marco (manual + `/code-review high` + PR). dep: M1-T9, M1-T8
  - Andamento: `/code-review high` feito e corrigido em duas rodadas (`f4b6c9b`..`d373268`, `b84f257`..`37af74a`, `3158277`), revisão opus aprovada. Faltam o teste manual no navegador e o push/PR de `saas/m0` e `saas/m1` (aguardam o Davi).

## M2: Postgres, migrações e isolamento

Branch `saas/m2`. Detalhar em `docs/superpowers/plans/AAAA-MM-DD-pulso-saas-m2.md` ao iniciar, a partir destas fichas.

- [x] **M2-T1: (`8c34667` `9d5165a` `3e19909` `8a5ae6a` `4f9ddfd`)M2-T1: Postgres de dev e `createPgDb`.**
  Arquivos: `docker-compose.dev.yml` (postgres:17, porta 5432, volume), `.env.example` (`DATABASE_URL`, `PULSO_TEST_DATABASE_URL`), `server/data/pg.mjs`, `test/data-pg.test.mjs`, `.github/workflows/ci.yml` (service postgres:17).
  Interface: `createPgDb(url: string, opts?: {max?: number}): Db` (spec §4.1) e `translatePlaceholders(sql: string): string` (`?` → `$1..$n`, ignorando `?` entre aspas simples). Parsers: `int8` (20) e `numeric` (1700) → `Number`.
  Mesma semântica de transação com `AsyncLocalStorage` (spec §4.1): o `db` externo dentro do contexto da `tx` usa o client da transação. Inclui os savepoints da M1-T1b (fila por contexto só com filho ativo, filho não aguardado desfeito, cancelamento em cascata). Pendências herdadas da M1-T6.INT: na troca de senha (`PUT /acessos/:userId/senha`, `fila.mjs` ~1134) o scrypt roda dentro da tx; calcular antes quando `hasAccess(req)` e a senha for válida (com Postgres ou scrypt assíncrono isso seguraria a conexão ou a trava). Pendências herdadas da M1-T6 (portabilidade para Postgres, onde erro de SQL aborta a tx): `DELETE /patients/:id` faz contagens com try/catch dentro da tx (usar savepoint por contagem ou tirar o try/catch quando as migrações garantirem as tabelas); `audit(h, …)` dentro da tx de `ligarProfissional` (savepoint ou fora da tx); `handleUpdateWebhook` (routes-growth) relê dentro de uma tx depois da checagem de DNS, sem mudar a ordem 404/400; `handleUpdateStudioClinic` usa `req.clinic` como padrão dos campos (pré-existente). Pendências herdadas da M1-T1b: (1) falha no SQL de savepoint (`ROLLBACK TO`/`RELEASE`) deve marcar a tx de topo como falha e recusar o COMMIT, nos dois adaptadores; (2) a spec §4.1, regra 5, deve dizer que o `db` externo chamado por um neto cancelado com o topo vivo grava no ancestral vivo. Aceite: os mesmos testes de `test/data-db.test.mjs` rodando contra os dois adaptadores (tabela de casos compartilhada), mais `"translatePlaceholders ignora ? em string"`: `"SELECT '?' , ?"` → `"SELECT '?' , $1"`, e mais `"COUNT vem como number"`.
- [x] **M2-T2: (`4b435c3` `01e39c2`)M2-T2: runner de migrações e baseline.**
  Arquivos: `server/migrate.mjs`, `server/migrations/20261206T0000_baseline.sql`, `scripts/schema-diff.mjs`.
  Interface: `migrate(db: Db, dir?: string): Promise<{applied: string[]}>`, com `pg_advisory_lock(727001)` e a tabela `schema_migrations(id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`. CLI: `node server/migrate.mjs`.
  Baseline = `SCHEMA_SQL` + todas as `ensureColumn` + todas as tabelas `ensure*` (`fila`, `problemas`, `midia`, `primeiro-acesso`, `ai`, `atendimento`, `ia-custos`, `routes-gestao/contracts`, `security/pulso_config`), traduzidas com tipos 1:1 (D4). `AUTOINCREMENT` vira `GENERATED BY DEFAULT AS IDENTITY`.
  Aceite: `node scripts/schema-diff.mjs` compara o SQLite (depois de `openDatabase` + todas as `ensure*`) com o Postgres (`information_schema`) e mostra **0 diferenças** de tabela, coluna e índice. Rodar `migrate` duas vezes não faz nada na segunda.
- [x] **M2-T3: (`7f86e2b` `13c3af8`)M2-T3: dialeto.** dep: M2-T2. Cada item tem um portão de grep com resultado 0 (ou a lista revisada anexada ao commit):
  - `INSERT OR IGNORE` (9) → `INSERT ... ON CONFLICT DO NOTHING`
  - `INSERT OR REPLACE` (5) → `ON CONFLICT (<pk>) DO UPDATE SET ...`
  - `MAX(estimated_value_cents, ?)` em `routes-public.mjs:687` e `:1500` → `GREATEST`
  - `datetime(created_at, '-3 hours')` (`routes-gestao.mjs:221`), `date(?, '-30 day')` (`routes-gestao.mjs:528`) e `datetime('now')` (`primeiro-acesso.mjs:23`) → calcular a data no JS e passar como parâmetro
  - `json_extract` (1) → `(col::json ->> 'campo')`
  - aliases camelCase (`routes-growth.mjs:1287-1292`) → entre aspas duplas
  - `LIKE` (31) → `ILIKE` onde o SQLite ignorava maiúsculas (todos os de busca)
  - `GROUP BY` (7): conferir cada um (coluna fora de agregação e fora do GROUP BY dá erro no PG)
  - `ORDER BY` em coluna que aceita NULL: listar e acrescentar `NULLS FIRST` onde o resultado dependia da ordem do SQLite
  - `PRAGMA`: removido do caminho do banco principal
  Aceite: lista anexada ao PR e testes verdes na M2-T4.
- [x] **M2-T4: (`17241c5`..`7042d60`)M2-T4: trocar o app para Postgres.** dep: M2-T3.
  Arquivos: `server/index.mjs` (`createApp({ databaseUrl })`), `server/seed.mjs`, `scripts/run-tests.mjs` (um banco por execução: `CREATE DATABASE pulso_test_<rand>`, migra, roda e faz `DROP`), `test/helpers/pg.mjs` (`withTestDb(fn)`), `scripts/popular-3-meses.mjs`, `scripts/usuario.mjs`.
  Aceite: `npm test` contra Postgres com 0 falhas, e o seed + popular-3-meses rodando sem erro.
- [x] **M2-T5: (`012af24` `083f5e6`..`e78f65b` `a80ab2b` `964b628` `a07ae5c`)M2-T5: trava por recurso no Postgres (D20).** dep: M2-T4.
  Reserva, reagendamento e API v1: `SELECT pg_advisory_xact_lock(hashtext(professional_id))` dentro do `tx`. Pagamento da fila: `SELECT ... FOR UPDATE` no atendimento. Setup: `LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE` ou uma restrição.
  Aceite: os testes de corrida da M1 passam **contra Postgres**, com 3 execuções seguidas sem falha intermitente.
- [x] **M2-T6: (`782caea` `fcce0f5` `aa42c75` `72af1c5`)M2-T6: suíte de isolamento cross-tenant.** ‖ com a M2-T5. dep: M2-T4.
  Arquivos: `test/isolation.test.mjs`, `test/isolation-allowlist.json`.
  Como funciona: duas contas, A e B, cada uma com clínica, paciente, consulta, nota, proposta, transação, contrato, exame, anexo, contato e webhook, e com textos-marcadores únicos (`MARCA_B_xxx`). O teste lista as rotas pela pilha do Express (`app.router.stack`, recursivo), e para cada rota de `/api/admin` e `/api/v1` com parâmetro `:id`/`:patientId`/… chama com a sessão (ou a chave de API) de A e os ids de B.
  Aceite: toda resposta é 403 ou 404 e nenhum corpo contém `MARCA_B_`. Rotas sem parâmetro rodam com o `X-Clinic-Id` de B e esperam 403. O relatório final mostra "rotas cobertas N / total N". Rota fora da cobertura só pode ficar na allowlist com motivo.
- [x] **M2-T7: (`36bce46` `2cc97c8` `4fbbbfa` `e95d2e7`)M2-T7: remover o SQLite do banco principal.** dep: M2-T5, M2-T6.
  Remover `openDatabase`, `getDb`, `ensureColumn`, todas as `ensure*` do banco principal e `wrapSqlite`, se nada mais usar. `datasus.mjs` continua com `node:sqlite`. `npm start` exige `DATABASE_URL`, e `server/index.mjs` roda `migrate` no boot **só** em dev (`NODE_ENV !== 'production'`). Atualizar `Dockerfile`, `README` e `docs/ARQUITETURA-E-API.md`.
  Aceite: `grep -rn "DatabaseSync" server` encontra só `datasus.mjs`, e os testes estão verdes.
- [x] **M2-T8: medição de desempenho local.** dep: M2-T7.
  Arquivos: `scripts/perf-smoke.mjs` (popular 3 meses e medir p50/p95 de 15 rotas principais, 200 chamadas cada).
  Aceite: tabela de resultados registrada em `docs/saas/perf-m2.md`, com os N+1 acima de 200 ms virando tarefas novas no M12.
- [x] **M2-REV:** portão do marco. Testes 0 falhas em Postgres (unit 153/153, e2e 43/4/0), isolamento 179/181 com allowlist justificada, cada tarefa revisada (opus) com correções aplicadas. O `/code-review high` do branch inteiro vai para o M11-REV (ver Registro de decisões).

## M3: Worker, fila e API sem estado (trilha A)

- [x] **M3-T1: pg-boss e worker.**
  Arquivos: `server/jobs/boss.mjs` (`createBoss(databaseUrl): Promise<PgBoss>`, `QUEUES` constante), `server/jobs/handlers/*.mjs`, `server/worker.mjs` (registra os handlers, encerra limpo com SIGTERM), `package.json` (`"worker": "node server/worker.mjs"`, dependência `pg-boss`).
  Interface: `enqueue(name: string, data: object, opts?): Promise<string>`, exportado por `server/jobs/boss.mjs` e usado pela API.
  Aceite: `test/jobs.test.mjs`, com `"job enfileirado pela API é processado pelo worker"` (worker no mesmo processo de teste).
- [x] **M3-T2: webhooks pela fila.** dep: M3-T1. `dispatchWebhookEvent` enfileira `webhook.deliver`, um por hook. O handler chama `deliverWebhook` com 5 tentativas e backoff exponencial. Aceite: o teste de webhook do run-tests continua verde (esperando o job) e um teste novo `"falha temporária é retentada"` passa.
- [x] **M3-T3: debounce da IA pela fila.** ‖ M3-T2. dep: M3-T1. Migração: `wa_contacts.ai_ticket INTEGER NOT NULL DEFAULT 0` e `wa_contacts.last_away_at TEXT`. Remover os Maps `turns`/`lastAway` (`ai.mjs:248-249`). Aceite: `"duas mensagens dentro do debounce geram uma resposta"`.
- [x] **M3-T4: entrada do WhatsApp pela fila.** dep: M3-T3. `POST /api/public/whatsapp/:clinicId/webhook` valida, enfileira `wa.inbound` e responde 200 em menos de 100 ms. O worker processa (gravar, distribuir, IA). Aceite: os testes de gateway do run-tests verdes.
- [x] **M3-T5: rate limit no Postgres.** ‖ M3-T2. Migração `rate_limits`. `createRateLimiter({ db })` com a mesma interface `check/hit`, feito com `INSERT ... ON CONFLICT DO UPDATE` atômico. Aceite: `"dois apps no mesmo banco somam as tentativas"`.
- [x] **M3-T6: presença no Postgres.** ‖ M3-T2. Migração `conversation_viewers`. Remover o Map de `atendimento.mjs:88`, com TTL de 60 s. Aceite: o teste de "quem está vendo" do run-tests verde com dois apps.
- [x] **M3-T7: DATASUS pela fila.** ‖ M3-T2. `POST /api/admin/sus/sync` enfileira `sus.sync` (`singletonKey`) e responde 202 com o id do job. `GET /api/admin/sus/sync/:jobId` informa o andamento. Cron mensal no dia 5. A API abre `sus.sqlite` em somente leitura. Aceite: teste com pacote fixture pequeno (ou SKIP sem base, igual à M0-T1).
- [x] **M3-T8: limpeza agendada.** dep: M3-T5, M3-T6. Cron diário às 03:30 (America/Sao_Paulo) que apaga sessões expiradas, `rate_limits` antigos, viewers e `webhook_logs` com mais de 90 dias. Aceite: teste do handler com dados vencidos e vigentes.
- [x] **M3-T9: `/api/ready` e prova de API sem estado.** dep: todas as anteriores. `/api/ready` checa o Postgres (`SELECT 1`) e o pg-boss. `docker-compose.dev.yml` ganha `api` ×2, `worker` e um `caddy` dev com balanceamento. Aceite: `scripts/stateless-smoke.mjs` faz login, 50 requisições alternando instâncias e uma reserva concorrente, com 0 erros. `grep -n "new Map()" server/*.mjs` sem estado entre requisições (conferir contra `docs/saas/estado-em-memoria.md`, menos o Baileys, que sai no M5).
- [ ] **M3-REV:** portão do marco.

## M4: Arquivos em object storage (trilha A)

- [x] **M4-T1: interface de storage.** (feito: `f70133b`; driver `s3` com SigV4 próprio sobre `fetch`, sem `@aws-sdk`, ver Registro de decisões)
  Arquivos: `server/storage/index.mjs` (`createStorage(env): Storage`), `server/storage/local.mjs`, `server/storage/s3.mjs` (`@aws-sdk/client-s3`), `docker-compose.dev.yml` (+ MinIO).
  Interface: `Storage = { put(key, buf, {contentType}): Promise<void>, getStream(key): Promise<{stream, contentType, size}>, del(key): Promise<void>, exists(key): Promise<boolean> }`. Chaves no formato `clinics/<clinicId>/<area>/<id>.<ext>`.
  Aceite: `test/storage.contract.test.mjs`, os mesmos casos nos dois drivers (local e MinIO).
- [x] **M4-T2: exames e anexos.** (feito: `a78b024`) ‖ M4-T3 e M4-T4. dep: M4-T1. `fila.mjs:757` e `:821` passam a usar o storage. O download faz stream pela API com a checagem de acesso atual, e a verificação de magic bytes continua. Aceite: os testes de exames e anexos verdes, e nenhum `writeFileSync` em `fila.mjs`.
- [x] **M4-T3: mídia do site.** (feito: `bbac4c4`) dep: M4-T1. `midia.mjs` passa a usar o storage, com rota pública de leitura `Cache-Control: public, max-age=86400` só para o prefixo `site/`. Aceite: os testes de mídia verdes.
- [x] **M4-T4: mídia do WhatsApp.** (feito: `73efb02`) dep: M4-T1. `whatsapp.mjs:573` (`mediaFilePath`) passa a usar o storage. Aceite: os testes de gateway com mídia verdes.
- [ ] **M4-REV:** portão + `grep -rn "writeFileSync\|mkdirSync" server` só em `datasus.mjs` e `secrets.mjs` (que vai para env/secret no M9).

## M5: WhatsApp gerenciado com Evolution API (trilha A)

- Nota da M1-T6.G6 (resolvida na M5-T5, `f67e6b4`): handlers pré-existentes do Baileys sem tratamento de erro (`fs.rmSync` fora de try em `connection.update`; `creds.update` → `saveCreds` sem catch) podiam gerar rejeição não tratada. No caminho que sobra (instalação própria) os dois viraram log.

- [x] **M5-T1: cliente Evolution.** (feito: `a812eef`; Evolution v2.3.8 fixada, conferida contra o container real)
  Arquivos: `server/wa/evolution-client.mjs`, `test/evolution-client.test.mjs` (servidor falso).
  Interface: `createEvolutionClient({ baseUrl, apiKey, fetchImpl })` com `createInstance(name, webhookUrl)`, `connect(name) → {qrBase64, pairingCode}`, `state(name) → 'open'|'close'|'connecting'`, `logout(name)`, `remove(name)`, `sendText(name, number, text)` e `sendMedia(name, number, {mediatype, mimetype, base64, fileName, caption})`. Versão do Evolution fixada em `docker-compose.dev.yml` (DUVIDAS Q5).
  Aceite: testes de contrato contra o servidor falso, com payloads reais capturados na M5-T7.
- [x] **M5-T2: provedor `evolution_managed`.** dep: M5-T1. (feito: `29a505b`)
  `WA_PROVIDERS.evolution_managed`, sem campos para a clínica. Config da plataforma: `PULSO_EVOLUTION_URL` e `PULSO_EVOLUTION_API_KEY`. `PULSO_WA_PROVIDERS` (padrão no SaaS: `evolution_managed,meta`) filtra o que a clínica vê.
  Rotas: `POST /api/admin/whatsapp/connect` (cria a instância `pulso_<clinicId>` + webhook com token), `GET /api/admin/whatsapp/qr` e `POST /api/admin/whatsapp/disconnect`. A tela `AdminConexoes.tsx` mostra o QR (polling a cada 3 s) e o status.
  Aceite: teste de integração com o servidor falso.
- [x] **M5-T3: normalizar a entrada.** dep: M5-T2. (feito: `4fb04a1`; eventos de conexão/QR capturados da Evolution real, mensagens pela documentação até a M5-T7) `MESSAGES_UPSERT`, `CONNECTION_UPDATE` e `QRCODE_UPDATED` viram o modelo `wa_messages`/`wa_connections`. A mídia em base64 vai para o storage. Aceite: fixtures reais em `test/fixtures/evolution/*.json`, com testes de cada evento.
- [x] **M5-T4: envio pela fila `wa.send`.** dep: M5-T2. (feito: `7db9c49`) 1 mensagem/s por instância (`singletonKey` + `startAfter`), 3 tentativas. Aceite: `"10 envios seguidos respeitam o intervalo"`.
- [x] **M5-T5: Baileys desligado no SaaS.** dep: M5-T2. (feito: `f67e6b4`; teste de boot real em processo filho, com controle fora do SaaS) Com `PULSO_SAAS=1`: sem `resumeSavedSessions` no boot e sem o provedor `baileys`. Remover o Map `sessions` do caminho SaaS. Aceite: `grep` + teste de boot em modo SaaS.
- [x] **M5-T6: limite `whatsapp_numbers`** (o gancho; a regra entra na M7-T3). (feito: `9b1fbb4` `d616630`; `assertLimit(tx, accountId, 'whatsapp_numbers', { clinicId })` dentro da tx do `connectManaged` e do `saveConfig`; stub com a assinatura do real, troca do import em `server/whatsapp.mjs` na integração)
- [x] **M5-T7: e2e real em dev.** (feito: `d9f5238`; sem número de teste: `scripts/evolution-smoke.mjs` contra a Evolution real (create/QR/conflito/webhook/connect/state/delete e webhook chegando ao host) e o runbook com o checklist de celular para o Davi; a captura das fixtures de mensagem fica nesse checklist) Evolution no compose dev, conexão por QR com um número de teste, envio e recebimento, captura dos fixtures e runbook `docs/saas/runbooks/whatsapp.md` (instância travada, reconectar, banimento).
- [ ] **M5-REV:** portão do marco.

## M6: Contas, cadastro, e-mail e superadmin (trilha B)

- [ ] **M6-T1: migração de contas.** Tabelas `accounts`, `platform_admins`, `platform_audit`, `impersonations`, `auth_tokens`, `email_outbox` (spec §5). `clinics.account_id` em duas etapas (expand: nulo + backfill de uma conta por dono atual; contract: `NOT NULL`). Aceite: migração idempotente + teste do backfill.
- [ ] **M6-T2: e-mail transacional.** ‖ M6-T1.
  Arquivos: `server/email/index.mjs` (`sendEmail({to, template, data}): Promise<void>`, que grava em `email_outbox` e enfileira `email.send`), `server/email/templates/*.mjs` (`verificar-email`, `redefinir-senha`, `convite-equipe`, `trial-acabando`, `pagamento-atrasado`, `somente-leitura`), driver `smtp` (nodemailer) e driver `outbox` (testes).
  Aceite: teste de cada template renderizando (assunto + texto + HTML) e do envio pelo driver outbox.
- Nota da M1-T8: `setupToken` (`security.mjs:54`) é gerado por instância; com 2+ réplicas cada uma mostra um código diferente. Até a M6-T3 desligar o `/api/auth/setup` no SaaS, fixar `PULSO_SETUP_TOKEN` por env no deploy (M9a). Mapa completo em [estado-em-memoria.md](estado-em-memoria.md).

- [ ] **M6-T3: cadastro aberto.** dep: M6-T1, M6-T2. `POST /api/auth/signup` com `{name, email, password, clinicName, captchaToken}`: captcha (DUVIDAS Q15, padrão Turnstile, desligado em teste), rate limit, e numa `tx` cria user + account(trial, `trial_ends_at` = agora + `PULSO_TRIAL_DIAS`) + clinic(slug único) + member owner. Depois manda o e-mail de verificação. Com `PULSO_SAAS=1`, `/api/auth/setup` responde 404 e o `setup` não adiciona mais o dono em todas as clínicas. Tela `src/pages/Cadastro.tsx`.
  Aceite: testes de sucesso, e-mail duplicado (409), captcha inválido (400) e 20 cadastros simultâneos com o mesmo slug gerando slugs únicos.
- [ ] **M6-T4: verificar e-mail e redefinir senha.** dep: M6-T3. `auth_tokens` com hash, validade de 24 h (verificação) e 1 h (redefinição), uso único. Rotas `POST /api/auth/verify-email`, `POST /api/auth/forgot` (resposta igual exista ou não o e-mail) e `POST /api/auth/reset`. Telas correspondentes. Aceite: testes de token expirado, reutilizado e válido. A redefinição derruba as outras sessões.
- [ ] **M6-T5: Modo Agência dentro da conta.** dep: M6-T1. `/agency/clinics*` cria e clona só dentro da conta do usuário, e só o owner da conta pode. Ponto de checagem `assertLimit(accountId, 'clinics')` (a regra real vem na M7-T3). Aceite: teste de que o owner da conta A não cria clínica na conta B, e de que um membro não-owner recebe 403.
- [ ] **M6-T6: autenticação da plataforma com TOTP.** ‖ M6-T3. `server/platform/auth.mjs` com `requirePlatformAdmin(role?)`. TOTP RFC 6238 com `node:crypto` (`totpGenerate(secret, t)`, `totpVerify(secret, code, window=1)`), com segredo cifrado no cofre. Fluxo de cadastro do TOTP no primeiro acesso, e a sessão ganha `platform_mfa_at` (validade de 12 h). CLI `scripts/superadmin.mjs --email x --role owner`. Aceite: testes com os vetores do RFC 6238, a rota de plataforma sem MFA respondendo 401 e um membro de clínica respondendo 403.
- [ ] **M6-T7: API do superadmin.** dep: M6-T6. Router `server/platform/routes.mjs` em `/api/platform`:
  - `GET /overview` (contas por status, trials vencendo em 7 dias, MRR estimado)
  - `GET /accounts?q=&status=&page=` e `GET /accounts/:id` (clínicas, uso, assinatura, eventos)
  - `POST /accounts/:id/suspend|reactivate|extend-trial|change-plan`, com `reason` obrigatório
  - `PUT /accounts/:id/overrides` (features e limites)
  - `GET /audit`
  - `GET /system` (filas do pg-boss: pendentes, falhas; instâncias do Evolution: status)
  Tudo grava em `platform_audit`. Aceite: testes por rota (permissão, efeito e auditoria).
- [ ] **M6-T8: UI do superadmin.** dep: M6-T7. `/superadmin` com shell próprio (`src/superadmin/Shell.tsx`) e páginas lazy em `src/superadmin/pages/`: `VisaoGeral`, `Contas`, `Conta`, `Planos` (UI pronta para a M7-T1), `Cobranca`, `Auditoria`, `Sistema`. Cliente `src/lib/api-platform.ts`. Seguir `DESIGN.md`. Aceite: `npm run typecheck` e navegação manual por todas as páginas com dados do seed.
- [ ] **M6-T9: impersonação de suporte.** dep: M6-T7. `POST /api/platform/impersonate {clinicId, reason}` cria uma sessão de 30 min com acessos `recepcao` e o redator clínico ativo, e a UI mostra uma faixa "Suporte acessando". O owner vê o histórico em "Minha conta". Aceite: testes de que o prontuário vem redigido, de que a sessão expira e de que tudo fica auditado.
- [ ] **M6-T10: tela "Minha conta" no painel da clínica.** dep: M6-T1. Dados da conta, clínicas da conta, histórico de acesso do suporte e espaço para a assinatura (M7-T5). Aceite: typecheck + teste manual.
- [ ] **M6-REV:** portão + `/security-review`.

## M7: Planos e cobrança com Asaas (trilha B)

- [ ] **M7-T1: catálogo de planos.** Migração `plans` + seed de 3 planos placeholder (DUVIDAS Q6) com `features_json`/`limits_json`. CRUD em `/api/platform/plans` e a página `Planos`. Aceite: testes do CRUD e de que um plano com assinatura ativa não pode ser apagado (só desativado).
- [ ] **M7-T2: direitos (entitlements).** dep: M7-T1. `server/billing/entitlements.mjs` com `getEntitlements(db, accountId): Promise<{status, features: Set<string>, limits: Record<string, number>, readOnly: boolean}>` (plano + overrides + status). Middlewares `requireFeature(key)` e `enforceWriteAccess`, todos fail-closed. Mapa rota → feature em `server/billing/feature-map.mjs`. Aceite: testes por status (trial, active, overdue, read_only, suspended, cancelled), por feature desligada (403 `FEATURE_NOT_IN_PLAN`), por somente leitura (POST dá 423 `ACCOUNT_READ_ONLY` e GET dá 200) e por erro interno (nega).
- [ ] **M7-T3: limites.** dep: M7-T2. `assertLimit(db, accountId, key)` nos pontos de criação: clínica, profissional, membro, número de WhatsApp e storage (soma em `storage_usage`, ou calculada). Aceite: um teste por limite.
- [ ] **M7-T4: cliente Asaas.** ‖ M7-T2. `server/billing/asaas.mjs` com `createCustomer`, `createSubscription`, `updateSubscription`, `cancelSubscription` e `listPayments`. Usa `ASAAS_API_KEY` e `ASAAS_ENV=sandbox|production`. Porta o padrão do Bio Leitura (cartão informado na fatura do Asaas, não no app). Aceite: testes contra um servidor falso.
- [ ] **M7-T5: checkout.** dep: M7-T4, M6-T10. Tela "Assinatura": escolher plano, criar cliente e assinatura no Asaas e mostrar o link da fatura. Trocar de plano = `updateSubscription`. Aceite: e2e no sandbox do Asaas (manual, documentado).
- [ ] **M7-T6: webhook do Asaas.** dep: M7-T4. `POST /api/public/billing/asaas`: valida o token (`ASAAS_WEBHOOK_TOKEN`), grava `billing_events` (`event_id` único, então evento repetido é ignorado) e aplica a máquina de estados da spec §6.3. Aceite: tabela de testes cobrindo **todas** as transições, inclusive evento repetido, evento fora de ordem (um `OVERDUE` antigo depois de `CONFIRMED` não rebaixa) e conta desconhecida.
- [ ] **M7-T7: crons de cobrança.** dep: M7-T6. Diário às 08:00: e-mail de trial acabando (D-3 e D-0), trial vencido vira `read_only`, carência vencida vira `read_only`, reconciliação com `listPayments`, e cancelado + N dias agenda `tenant.export` e `tenant.purge` (M10). Aceite: testes dos handlers com relógio injetado.
- [ ] **M7-T8: interface da cobrança.** dep: M7-T2. Faixas (dias de trial, pagamento atrasado, somente leitura), botões desabilitados em somente leitura, site público com "temporariamente indisponível" quando a conta não está ativa, e a página `Cobranca` no superadmin. Cliente `src/lib/api-billing.ts`. Aceite: typecheck + teste manual por status (usar o superadmin para forçar).
- [ ] **M7-REV:** portão + `/security-review`.

## M8: Domínios e links públicos por clínica (trilha B, depois do M7)

- [ ] **M8-T1: classificar o host.** `PULSO_ROOT_DOMAIN`, `PULSO_APP_HOST`. Middleware `classifyHost(req) → {kind: 'app'|'clinic'|'custom'|'root', clinic?}`. Aceite: testes por tipo de host, incluindo host desconhecido (404) e slug inexistente (404).
- [ ] **M8-T2: domínio próprio.** dep: M8-T1. Migração `clinic_domains`. API `POST/DELETE /api/admin/domains` e `POST /api/admin/domains/:domain/verify` (TXT `_pulso.<domínio>` = token). UI no Estúdio do Site. Aceite: testes com resolvedor DNS injetado.
- [ ] **M8-T3: configuração dinâmica do Traefik (spec D14).** dep: M8-T2. Job `domains.sync` (disparado ao ativar ou remover um domínio, e por um cron a cada 10 min) gera `bioleitura-dominios.yaml` com um router por domínio ativo: `Host(\`dominio\`)`, entrypoint `https`, `tls.certResolver: letsencrypt` e o service da API. A escrita é atômica (arquivo temporário + rename) em `PULSO_TRAEFIK_DYNAMIC_DIR` (volume `/data/coolify/proxy/dynamic` montado só no worker). Interface: `renderTraefikDomains(domains: {domain: string}[], serviceUrl: string): string`. Aceite: teste de snapshot do YAML e teste da escrita atômica. A emissão real do certificado num domínio de teste fica na M9a-T4.
- [ ] **M8-T4: `publicOriginFor(clinic)`.** dep: M8-T1. Substitui `origemPublica` em todos os links (confirmar, triagem, proposta, Pix, ICS, TV, mensagens de WhatsApp). Ordem: domínio ativo, depois `https://<slug>.<raiz>`. Aceite: `grep -rn "origemPublica" server` resulta em 0, e testes dos links por clínica.
- [ ] **M8-T5: SPA por host.** dep: M8-T1. A landing descobre a clínica por `GET /api/public/site` (resolvida pelo host). O painel (`/admin`, `/superadmin`) só abre em `app.<raiz>` (em outro host, redireciona). Confirmar, triagem, proposta e TV funcionam no host da clínica. Aceite: testes de rota + teste manual com hosts locais (`*.localhost`).
- [ ] **M8-T6: site da plataforma.** dep: M8-T5. Página raiz com venda, planos públicos (`plans.public = 1`), link para o cadastro, termos e privacidade da plataforma. O texto é placeholder (DUVIDAS Q2/Q16). Aceite: typecheck + teste manual.
- [ ] **M8-T7: cookies, CORS e CSRF por host.** dep: M8-T5. Cookie de sessão host-only em `app.<raiz>`, CSRF aceitando só a origem do app, e `/api/public` funcionando na mesma origem em cada host. Aceite: testes de CSRF entre hosts e `/security-review`.
- [ ] **M8-REV:** portão (testes locais com `*.localhost`). Certificados de domínio próprio e de subdomínio são testados na M9a-T4.

## M9a: Infra base e staging (depois do M10; infra por último)

> A VPS já tem Coolify (2 vCPU, 8 GB, 100 GB NVMe). Tarefas que mexem na VPS ou no painel do Coolify são **operações fora do repositório**: o agente prepara os arquivos e o runbook, e o Davi (ou o agente, com autorização explícita) aplica.

- [ ] **M9a-T1: conferir a VPS e o Coolify.** Runbook `docs/saas/runbooks/vps-coolify.md`: versão do Coolify, ssh só com chave, ufw (22, 80, 443 e a porta do painel do Coolify restrita), unattended-upgrades e o que mais já roda na VPS (RAM livre real). Aceite: runbook preenchido com a saída de `free -h`, `df -h`, `docker ps` e a versão do Coolify.
- [ ] **M9a-T2: imagem.** `Dockerfile` multi-stage, usuário não-root e `server/entry.mjs` escolhendo o papel por `PULSO_ROLE=api|worker|migrate`. `HEALTHCHECK` em `/api/ready`. Aceite: `docker build` + `docker run` local nos três papéis.
- [ ] **M9a-T3: recursos no Coolify.** Projeto "Bio Leitura" com o ambiente `production`, contendo: PostgreSQL 17 (recurso de banco, com parâmetros conforme o orçamento), aplicação `api` (Docker Image do GHCR, healthcheck `/api/ready`, pre-deployment `PULSO_ROLE=migrate`, domínio `app.<raiz>`), aplicação `worker` (mesma imagem, `PULSO_ROLE=worker`, sem domínio, volume `/data/coolify/proxy/dynamic`) e o serviço Evolution API (database `evolution` separado). **Orçamento de RAM** em `docs/saas/orcamento-ram.md`, com limite por container (Coolify ~1 GB, Postgres 1,5 GB, api 512 MB, worker 512 MB, Evolution 2 GB, staging 1,5 GB, folga 1 GB). Aceite: tudo de pé com `/api/ready` respondendo 200.
- [ ] **M9a-T4: certificados.** Traefik do Coolify com DNS challenge Cloudflare para `*.<raiz>` (wildcard) e HTTP challenge para os domínios próprios (M8-T3). Aceite: certificado emitido em staging para o app, um subdomínio e um domínio de teste (inclui a validação real da configuração dinâmica gerada pela M8-T3).
- [ ] **M9a-T5: segredos.** Variáveis de ambiente marcadas como secretas no Coolify (`DATABASE_URL`, `PULSO_MASTER_KEY`, Asaas, SMTP, Evolution, S3, Cloudflare). `.env.production.example` sem valores. Aceite: `grep` no repositório sem segredo e o app lendo as variáveis.
- [ ] **M9a-T6: staging.** Ambiente `staging` no mesmo projeto do Coolify (DUVIDAS Q11), com banco próprio, limites baixos, Asaas sandbox e Evolution compartilhado com prefixo de instância `stg_`. Aceite: staging acessível em `staging.<raiz>`.
- [ ] **M9a-T7: volume do sus.sqlite (revisão do M3b, menor 4).** O `sus.sqlite` está em WAL: o worker escreve e a API lê o mesmo arquivo, o que só funciona com o volume no **mesmo host** (o WAL usa memória compartilhada, `-shm`; NFS ou volume de rede não serve). No Coolify, `api` e `worker` montam o mesmo volume local da VPS. Com um segundo servidor, a base SUS passa a ser distribuída pelo object storage (D6, M12-T1). Aceite: volume declarado nas duas aplicações e o Radar SUS lendo depois de um `sus.sync` do worker.
- [ ] **M9a-REV**

## M9b: Produção (depois do M9a)

- [ ] **M9b-T1: backups.** Backup agendado do Coolify (pg_dump) **a cada hora** para o object storage (bucket separado do de arquivos), retenção de 30 dias (DUVIDAS Q21), cobrindo os bancos da aplicação e do `evolution`, com versionamento no bucket de arquivos. Aceite: `docs/saas/runbooks/restore.md` com uma restauração real num banco novo e o RTO medido.
- [ ] **M9b-T2: CI/CD.** GitHub Actions: no push em `main`, testes, build, push para o GHCR (`bioleitura:<sha>`) e chamada ao webhook de deploy do Coolify (staging). Numa tag `v*`, o webhook de produção. O rollback é o redeploy da imagem anterior pelo Coolify (documentado). Aceite: um deploy completo em staging pelo pipeline.
- [ ] **M9b-T3: monitoramento.** Monitor externo em `/api/ready` (DUVIDAS Q14), alertas de disco > 80%, RAM > 85% e fila com falhas > 0 por e-mail, e logs JSON com rotação. Aceite: alerta disparado de propósito em staging.
- [ ] **M9b-T4: carga.** `deploy/k6/clinicas.js` simulando 50 clínicas (agenda, fila, conversas, reserva pública). Aceite: p95 < 500 ms e 0 erros em staging, com os resultados em `docs/saas/carga.md`.
- [ ] **M9b-T5: deploy sem queda.** Deploy no meio do k6. Aceite: 0 respostas 5xx.
- [ ] **M9b-REV:** portão + `/security-review`.

## M10: Segurança e LGPD multi-tenant

- [ ] **M10-T1: isolamento com 100% de cobertura.** Estender a M2-T6 para `/api/platform` (um não-admin sempre negado), rotas públicas por token (token de A não serve para B), host (o subdomínio de A não entrega dado de B) e chave de API de A contra B. Aceite: relatório com 100% de cobertura e allowlist vazia ou justificada.
- [ ] **M10-T2: chave por clínica.** ‖ M10-T1. `secrets.mjs`: HKDF(chave mestra, `clinic_id`) + job de recifragem. Aceite: teste de que o segredo de A não decifra com a chave de B, e recifragem idempotente.
- [ ] **M10-T3: exportação total.** ‖ M10-T1. Job `tenant.export`: ZIP com JSON por tabela + arquivos do storage, link assinado por e-mail com validade de 72 h, disparado pelo owner ou pelo superadmin. Aceite: teste de que o ZIP contém só dados da clínica (marcadores da M2-T6).
- [ ] **M10-T4: offboarding.** dep: M10-T3. Cancelado, depois N dias de leitura (DUVIDAS Q7), depois aviso final, depois `tenant.purge` com dry-run, respeitando a retenção do prontuário decidida em DUVIDAS Q16, e com auditoria. Aceite: testes com relógio injetado e de que o dry-run não apaga nada.
  - **Arquivos no storage (revisão do M4, M1):** excluir clínica (purge) ou paciente precisa apagar também os objetos `clinics/<clínica>/{exames,anexos,site,whatsapp}/` (o `ON DELETE CASCADE` só tira as linhas). Purge da clínica: listar e apagar o prefixo inteiro pela fila `storage.del` (lote, com retentativa); exclusão de paciente: as chaves de `exames.file_path`, `anexos.file_path` e a mídia das conversas ligadas a ele. Hoje nenhuma rota apaga clínica ou paciente com arquivo.
- [ ] **M10-T5: revisão de segurança.** `/security-review` do branch, checklist OWASP ASVS L2 em `docs/saas/seguranca-asvs.md` e `npm audit --omit=dev --audit-level=high` no CI. Aceite: achados altos corrigidos.
- [ ] **M10-T6 (opcional): RLS.** Avaliar as políticas RLS por `app.clinic_id` nas tabelas da clínica, atrás de flag. Decidir e registrar no Registro de decisões.
- [ ] **M10-T7: textos legais.** Modelos de Termos do SaaS, DPA (operador) e Política de privacidade da plataforma, com `[campos]`. Revisão por advogado (DUVIDAS Q16).
- [ ] **M10-REV**

## M11: Go-live (piloto)

- [ ] **M11-T1: itens do upstream.** Remover da UI do SaaS o Pedágio e os links pessoais do autor original, mantendo `LICENSE` e créditos (DUVIDAS Q20). Reescrever o `README.md` para o produto Bio Leitura. (A marca já entrou na M0-T4.)
- [ ] **M11-T2: runbooks.** Restauração, incidente, rotação de chaves, Evolution travado, fila acumulada, disco cheio e rollback, em `docs/saas/runbooks/`.
- [ ] **M11-T3: checklist go/no-go.** Todos os portões verdes, restauração testada nos últimos 30 dias, k6 aprovado, textos legais aprovados, monitor ativo e canal de suporte definido.
- [ ] **M11-T4: piloto.** Colocar as primeiras clínicas (DUVIDAS Q26), coletar feedback e registrar incidentes.
- [ ] **M11-REV:** `/code-review high` + `/security-review` do branch inteiro antes de abrir ao público.

## M12: Scale-out e dívidas (por gatilho, depois do go-live)

- [ ] **M12-T1:** segundo servidor. Postgres gerenciado ou numa VPS dedicada, Evolution numa VPS própria e `sus.sqlite` distribuído pelo object storage (o worker publica e cada nó baixa).
- [ ] **M12-T2:** endurecer os tipos no Postgres (timestamptz, boolean, jsonb), coluna a coluna, em expand/contract.
- [ ] **M12-T3:** N+1 listados na M2-T8: ver M12-T7 e M12-T8 (medição em `docs/saas/perf-m2.md`).
- [ ] **M12-T4:** decisão sobre RLS (se a M10-T6 adiou).
- [ ] **M12-T5:** PITR com WAL-G (RPO de minutos) no lugar do pg_dump horário.
- [ ] **M12-T6:** chave de idempotência gerada pela tela no pagamento manual da fila (UUID ao abrir o formulário, cabeçalho, coluna UNIQUE), para que clique duplo não gere duas entradas (DUVIDAS Q30). Hoje o botão fica desabilitado durante o envio; o Pix já é idempotente pelo `transactionId`.
- [ ] **M12-T7:** lista e busca de pacientes (`GET /api/admin/patients`, p95 228 ms com c1 e 573 ms com c10 na M2-T8). Causa: 8 subconsultas correlacionadas por paciente, com Seq Scan em `appointments` e `transactions` por falta de índice em `patient_id`, e sem paginação (filtra em JS). Correção: índices `appointments(patient_id, ...)` e `transactions(patient_id)`, agregados por `JOIN`/`LATERAL`, busca e paginação no SQL. Aceite: p95 < 50 ms (c1) e < 150 ms (c10) no volume de `perf:smoke`.
- [ ] **M12-T8:** `GET /api/admin/overview` (CRM/funil, p95 207 ms com c10 na M2-T8). `EXPLAIN ANALYZE` das consultas internas depois da M12-T7; se ainda passar de 200 ms, agregar no SQL ou cachear por poucos segundos. Remedir contratos (base demo sem contratos) e a API v1 de pacientes (156 ms com c10) em ambiente quieto.
- [ ] **M12-T9: índice novo em tabela grande sem travar escrita (revisão do M4, M8).** Regra: depois do go-live, índice novo em tabela grande (`wa_messages`, `appointments`, `audit_logs`, `webhook_logs`, `pgboss.job`...) é `CREATE INDEX CONCURRENTLY`, fora de tx. **Limitação atual:** o runner (`server/migrate.mjs`) roda todas as migrações pendentes numa tx só, e `CONCURRENTLY` não roda em tx; até esta tarefa, um índice desses vai num script manual (`psql -c "CREATE INDEX CONCURRENTLY IF NOT EXISTS ..."` antes do deploy) e a migração do repositório só faz `CREATE INDEX IF NOT EXISTS` do mesmo nome (vira no-op em produção, cria em dev e nos testes). Fazer: marcador no arquivo (`-- pulso:sem-tx`) que o runner aplica sozinho, fora da tx e sem o lock de tx (com `pg_advisory_lock` de sessão), registrando em `schema_migrations` depois. Aceite: migração marcada cria o índice CONCURRENTLY num banco com escrita concorrente sem bloquear `INSERT`.

---

## Registro de decisões (rulings durante a execução)

Formato: `AAAA-MM-DD · tarefa · Decisão: <o que> · Por quê: <motivo> · Custo se errado: <custo>`

- 2026-12-05 · planejamento · Decisão: rota B (escalável), conforme o pedido do Davi · Por quê: o banco não fica no mesmo processo, o WhatsApp vai para um serviço consolidado, e superadmin e worker são exigidos · Custo se errado: tempo a mais antes do primeiro cliente.
- 2026-12-05 · planejamento · Decisão: migração em duas etapas (async sobre SQLite e depois Postgres) · Por quê: isola os riscos e mantém testes verdes a cada passo · Custo se errado: um marco a mais.
- 2026-12-05 · planejamento · Decisão: o plugin superpowers não está carregado nesta sessão (instalado em `~/.claude`, sessão em `~/.claude-antigravity`), então as skills foram lidas direto de `~/.claude/plugins/cache/superpowers-marketplace/superpowers/6.4.2/skills/` e seguidas manualmente · Custo se errado: nenhum.

- 2026-12-05 · aprovação · Decisão: marca **Bio Leitura**, com logo e ícone do projeto bio_leitura (Q2); a troca entra cedo (M0-T4), antes do M1, para não conflitar com a conversão do servidor · Por quê: resposta do Davi · Custo se errado: baixo.
- 2026-12-05 · aprovação · Decisão: **Coolify** no lugar de Swarm + Caddy (Q12); domínio próprio por configuração dinâmica do Traefik; backup horário do Coolify (RPO ≤ 1 h), com PITR em M12-T5 · Por quê: o Coolify já está na VPS e cobre proxy, TLS, rolling, backups e ambientes · Custo se errado: médio (alternativa registrada na spec D14 e D15).
- 2026-12-05 · aprovação · Decisão: VPS com 2 vCPU, 8 GB e 100 GB NVMe (Q22); Evolution API confirmado (Q5); execução subagent-driven · Por quê: respostas do Davi · Custo se errado: nenhum.

- 2026-12-05 · M0-REV · Decisão: a revisão profunda do branch (`/code-review high`) do M0 roda junto com a do M1 (M1-T10), porque o plano é um só (M0+M1) · Por quê: o diff do M0 é pequeno e foi revisado tarefa a tarefa · Custo se errado: baixo.
- 2026-12-05 · M0-REV · Decisão: o trabalho continua empilhado localmente (`saas/m1` a partir de `saas/m0`) sem push nem PR · Por quê: push e PR são ações externas que exigem autorização · Custo se errado: nenhum (os PRs saem depois na ordem).

- 2026-12-05 · M1-T1 · Decisão: semântica de transação com AsyncLocalStorage (o `db` externo dentro da tx entra nela), handle por tx que rejeita `tx ja encerrada` depois do fim e `tx` aninhada que lança. Vale também para o adaptador Postgres · Por quê: evita deadlock de helpers e escrita perdida por continuação vazada · Custo se errado: médio.
- 2026-12-05 · M1-T6 · Decisão: grupos G1-G6 em worktrees paralelas com regra de fronteira (função ou método chamado por arquivo de outro grupo fica síncrono e vai para a M1-T6.INT) · Por quê: evita conflito entre grupos e Promise usada como valor · Custo se errado: baixo.
- 2026-12-05 · M1-T6.G3 · Decisão (mudança de regra): reagendar consulta já cancelada responde 409 `ALREADY_CANCELLED`, também sem concorrência; antes reativava a consulta · Por quê: a tela não oferece esse caminho, o `confirm` já recusa igual e reviver uma consulta cancelada pela clínica é falha · Custo se errado: baixo.
- 2026-12-05 · M1-T6.G4 · Decisão (mudança de regra): pagamento com `transactionId` já pago responde 409 `ALREADY_PAID` (antes: 400 `INVALID_AMOUNT` sem valor, ou entrada duplicada com valor). A janela heurística de 10 s proposta foi descartada porque recusava pagamento dividido legítimo · Por quê: o `transactionId` do Pix é chave de idempotência real · Custo se errado: baixo.
- 2026-12-05 · M1-T6.G6 · Decisão (mudança de ordem): o hook da equipe roda antes do da IA (`setHooks({prioridade})`) e dentro de `db.tx`; a IA passa a responder a mensagem que entregou a conversa ao agente (antes pulava essa e respondia a partir da seguinte). Download de mídia do Baileys com timeout de 45 s e texto de falha já existente · Por quê: com o código assíncrono, a distribuição precisa ser atômica e um download travado parava a sessão inteira · Custo se errado: baixo.
- 2026-12-05 · M1-T6 · Decisão: toda leitura seguida de escrita dependente nas rotas convertidas (estado de consulta, contrato, pagamento, acessos, galeria, paciente) relê o estado com `tx` dentro da transação; testes de corrida usam `test/helpers/com-latencia.mjs` e passam por mutation check · Por quê: no código síncrono essas sequências eram atômicas; as revisões acharam regressões reais (contrato cancelado reativado, consulta finalizada voltando a em andamento, pacientes duplicados) · Custo se errado: nenhum.
- 2026-12-05 · planejamento · Decisão: **infra por último** — M9a (Coolify/staging) e M9b (produção) passam para depois do M10, logo antes do go-live (M11); M8 deixa de depender da M9a-T4 e as validações em staging dos marcos anteriores vão para M9a/M9b · Por quê: pedido do Davi · Custo se errado: problemas específicos do ambiente (Traefik, RAM, Coolify) aparecem mais tarde; mitigado pelo compose de dev.
- 2026-12-05 · M1-T10 · Decisão: PATCH de paciente recusa etapa fora do funil só quando ela muda de fato; devolver a etapa atual (ex.: `active_patient` gravada pelo aceite público de proposta) continua 200 · Por quê: a validação contra a leitura da tx quebrava clientes de API que reenviam a ficha inteira · Custo se errado: baixo.
- 2026-12-06 · M2 · Decisão: trilhas A e B começaram em worktrees a partir de `b4a80ed` (antes da M2-T5..T8), em paralelo com o fim do M2, e recebem o `saas/m2` final por merge na fronteira de metade (A depois do M4, B depois do M7a) · Por quê: prazo de 06/12 · Custo se errado: conflitos de merge (pequenos, resolvidos pelo controlador).
- 2026-12-06 · M2-T5 · Decisão: releituras que gravam sem apagar usam `FOR NO KEY UPDATE` (`forNoKeyUpdate`); `FOR UPDATE` só onde a tx apaga a linha; travas consultivas (`lockResource`) antes das de linha, em ordem canônica · Por quê: `FOR UPDATE` no pai depois de INSERT de filha dá deadlock (reproduzido) · Custo se errado: baixo.
- 2026-12-06 · M2-T6 · Decisão: vazamentos cross-tenant achados pela suíte foram corrigidos (lançamento financeiro, Pix avulso e ações do Radar aceitavam ids de outra clínica; leituras de lançamentos sem `clinic_id`) · Por quê: objetivo da tarefa · Custo se errado: nenhum.
- 2026-12-06 · M2-T7 · Decisão: `schema-diff` compara o Postgres migrado com o retrato `scripts/schema-esperado.json`; toda migração nova exige `npm run schema:diff -- --gravar` no mesmo commit; `db-calls-report` removido · Por quê: sem SQLite não há mais lado para comparar · Custo se errado: baixo.
- 2026-12-06 · M2-REV · Decisão: o `/code-review high` do branch inteiro do M2 fica para o M11-REV (junto com M3–M10), porque cada tarefa do M2 passou por revisão própria (opus) com mutation checks · Por quê: prazo de 06/12 · Custo se errado: achado transversal aparece mais tarde.

- 2026-12-06 · M3-T1 · Decisão: fila com dois drivers e a mesma interface (`server/jobs/boss.mjs`): `pgboss` quando o app abre o Postgres por URL (produção, e2e) e `memory` (timers no processo) só para o SQLite até a M2-T7 e para testes que passam um `db` pronto · Por quê: a suíte sem env continua verde enquanto o SQLite existir, sem pg-boss no SQLite · Custo se errado: baixo (o driver memory sai junto com o SQLite, se ninguém mais usar).
- 2026-12-06 · M3-T1 · Decisão: `enqueue(name, data, opts)` é método do objeto `Jobs` do app (`createApp` devolve `jobs`), não função de módulo; os ~30 chamadores de `dispatchWebhookEvent(db, ...)` acham a fila por `vincularJobs(db, jobs)`/`jobsDoDb(db)` (WeakMap); sem vínculo (scripts), entrega inline como antes · Por quê: vários apps no mesmo processo (testes, dois "processos" no mesmo banco) e nenhuma assinatura de rota muda · Custo se errado: baixo.
- 2026-12-06 · M3-T1 · Decisão: o worker é `createApp({ role: "worker" })` sem `listen` (mesmos serviços de WhatsApp, IA e equipe); `db.close()` do app com pg-boss também para a fila (graceful), para scripts e testes que só fecham o banco não pendurarem o processo; `PULSO_ROLE=migrate` só roda as migrações do app (o schema `pgboss` o próprio pg-boss instala no `start`, com trava) · Por quê: desenho mais simples, zero duplicação de montagem · Custo se errado: baixo.
- 2026-12-06 · M3-T2 · Decisão: entrega barrada pelo porteiro de SSRF (endereço interno em produção) não retenta; o mesmo `eventId` vai em todas as tentativas do evento; cada tentativa grava a sua linha em `webhook_logs` · Por quê: endereço proibido é erro de cadastro, não de rede, e o receptor precisa deduplicar · Custo se errado: nenhum.
- 2026-12-06 · M3-T3 · Decisão: `ai.reply` sem retentativa (a resposta pode ter saído antes da falha); `wa.inbound` com 2 retentativas (idempotente pelo `waId`); jobs concluídos dessas filas e de `webhook.deliver` somem em 1 dia (`deleteAfterSeconds`, dado pessoal no payload) · Por quê: evita mensagem duplicada ao paciente e guarda o mínimo (LGPD) · Custo se errado: baixo.
- 2026-12-06 · M3-T4 · Decisão (mudança de contrato): o webhook do WhatsApp responde `{ ok: true, queued: N }` (mensagens de paciente enfileiradas) em vez de `{ ok, received }`; a rota não lê o banco, então a reentrega também entra na fila e o worker a ignora pelo `waId`; evento sem mensagem de paciente (status, grupo) nem entra na fila · Por quê: responder na hora sem tocar o banco; Meta e gateways não leem o corpo · Custo se errado: baixo.
- 2026-12-06 · M3-T4 · Decisão: o worker processa um `wa.inbound` (todas as mensagens de um POST, na ordem) com concorrência 1 por worker e espera os ganchos (`handleInbound(..., { esperarGanchos: true })`): distribuição e regras automáticas rodam dentro do job e a IA só enfileira `ai.reply`; IA e webhooks rodam com concorrência 4 · Por quê: ordem de chegada com um worker e o job só termina com tudo gravado (o `drain` dos testes é confiável) · Custo se errado: médio com mais de um worker (ordem entre workers: ver pendência da M5).
- 2026-12-06 · M3-T5 · Decisão: `rate_limits` com `key` (escopo do limitador + chave), `window_id` (token da reserva: o `release` só desconta a própria janela, mesmo com reset ou janela nova no mesmo ms), `window_start`/`expires_at` em ms (BIGINT) e `count`; `take` é um `INSERT ... ON CONFLICT DO UPDATE ... WHERE (vencida OR count < max) RETURNING` (sem linha = negado); `check/take/release/reset/hit` viram assíncronos com `db` e o Map fica só sem `db` (scripts, testes de unidade); a tabela também existe no SQLite (DDL de boot) para a suíte sem env usar o mesmo caminho · Por quê: atômico entre instâncias sem trava extra, e o comportamento de reserva/devolução de hoje fica igual · Custo se errado: baixo.
- 2026-12-06 · M3-T6 · Decisão: `conversation_viewers` usa `contact_id` (a conversa é o contato em `wa_contacts`, como na spec §5) + `clinic_id`, PK `(contact_id, user_id)`, `seen_at` em ms; a tela continua mostrando quem abriu nos últimos 15 s (como antes) e o TTL de 60 s é o da linha (apagada no toque da conversa e no `housekeeping`) · Por quê: mantém a UX e cumpre o TTL sem uma limpeza por minuto · Custo se errado: nenhum.
- 2026-12-06 · M3-T7 · Decisão: fila `sus.sync` com política `exclusive` + `singletonKey` (o segundo pedido recebe o id do job que já está na fila ou rodando), sem retentativa, 1 h de expiração; `POST /api/admin/sus/sync` responde 202 `{ jobId }` e `GET /sync/:jobId` devolve `queued/running/done/failed` com o resultado ou o erro; a tela do Radar SUS acompanha o job (`src/lib/sus-sync.ts`); sem fila (scripts) a rota sincroniza inline como antes; a API abre `sus.sqlite` com `readOnly` (uma conexão de escrita curta só cria o schema se o arquivo não existe) · Por quê: importar leva minutos e só o worker escreve · Custo se errado: baixo. **Requisito de infra:** `sus.sqlite` num volume compartilhado entre worker e APIs.
- 2026-12-06 · M3-T7/T8 · Decisão: crons no pg-boss (`schedule` com `tz: America/Sao_Paulo`, registrados só por quem consome): `sus.sync` dia 5 às 04:00 e `housekeeping` às 03:30; na fila `memory` o cron só fica registrado (não dispara) · Por quê: um disparo por horário entre workers, guardado no banco · Custo se errado: nenhum.
- 2026-12-06 · M3-T8 · Decisão: `housekeeping` apaga só o vencido: sessões com `expires_at` passado, `rate_limits` com a janela fechada, presença com mais de 60 s e `webhook_logs` com mais de 90 dias; devolve as contagens (ficam no job); fila `exclusive`, 1 retentativa · Por quê: o mínimo da spec §4.3 · Custo se errado: nenhum.
- 2026-12-06 · M3-T9 · Decisão: `/api/ready` confere `SELECT 1` no banco e `jobs.ready()` (fila não parada e `pgboss.version` respondendo), cada um com 3 s, 503 se falhar; o Caddy do profile `stack` usa `/api/ready` como health do round-robin; o HEALTHCHECK da imagem segue no `/api/health` (liveness) · Por quê: rollout espera prontidão; liveness não derruba o container por um soluço do banco · Custo se errado: nenhum.
- 2026-12-06 · M3-T9 · Decisão: a prova sem estado (`scripts/stateless-smoke.mjs`) roda sem docker (2 `createApp` papel `api` + 1 `worker` em portas efêmeras) e também na suíte (`test/stateless-smoke.test.mjs`, só com Postgres); a parte da reserva concorrente fica `todo` (CORRIDA_PG) até a integração com a M2-T5 (trava da agenda, branch `saas/m2`), porque esta branch saiu antes dela · Por quê: não duplicar a M2-T5 em paralelo · Custo se errado: baixo (depois da integração, rodar `node scripts/stateless-smoke.mjs` e tirar o todo).
- 2026-12-06 · revisão M3a · Decisão: `wa.inbound` vira um job por contato (`group: { id: clinica:8 últimos dígitos }`, `groupConcurrency: 1` no pg-boss, encadeamento por grupo na fila `memory`) com concorrência 4 por worker; o envio de regra automática (boas-vindas, palavra-chave, fora do horário) sai do `wa.inbound` e vira `ai.reply` do tipo `rule`; `wa.inbound` com 10 tentativas (2 s a 5 min) e, como `webhook.deliver`, fila de falhas (`*.dead`, 14 dias); retentativa de `wa.inbound` refaz os ganchos da mensagem já gravada; falha ao agendar/gerar a resposta da IA marca `needs_human` + `ai_error` · Por quê: uma clínica com provedor lento não segura a entrada das outras, ordem vale por conversa mesmo com vários workers, e nenhuma mensagem some sem rastro · `ai.reply` também em grupo por contato (`groupConcurrency: 1`): a boas-vindas sai antes da resposta da IA da mesma conversa (o e2e no SQLite pegou a inversão sem o grupo) · Custo se errado: baixo.
- 2026-12-06 · M4-T1 · Decisão: driver `s3` sem `@aws-sdk/client-s3` (não instalado e sem `npm install` nesta fase): assinatura AWS SigV4 própria sobre `fetch` + `node:crypto` (HMAC-SHA256), PUT/GET/DELETE/HEAD de objeto em path-style, com o hash do corpo assinado (nada de `UNSIGNED-PAYLOAD`); conferido com o vetor oficial da AWS (GET Object) e contra o MinIO (inclusive segredo errado → `SignatureDoesNotMatch`) · Por quê: nenhuma dependência nova; o mesmo código serve MinIO, Cloudflare R2 (`PULSO_S3_REGION=auto`), Backblaze B2 e AWS · Custo se errado: baixo (multipart e URL pré-assinada, se um dia precisar, são acréscimos no mesmo arquivo).
- 2026-12-06 · M4-T1 · Decisão: interface `put/getStream/del/exists` + `driver`; `getStream` do que não existe rejeita com `code: "STORAGE_NOT_FOUND"`; `del` é idempotente; chave `clinics/<clinicId>/<área>/<nome>` (`storageKey`, áreas `exames`, `anexos`, `site`, `whatsapp`) e qualquer chave com `..`, barra inicial, barra invertida ou segmento vazio é recusada (`TypeError`); o driver `local` grava atômico (temporário + rename) e deduz o tipo pela extensão; `createApp` aceita `storage` pronto ou monta pelo ambiente (`PULSO_STORAGE`, `storageDir` para testes) · Por quê: contrato mínimo da ficha, igual nos dois drivers · Custo se errado: nenhum.
- 2026-12-06 · M4-T1 · Decisão: MinIO de dev no profile `storage` do `docker-compose.dev.yml` com a imagem `coollabsio/minio` (portas 9010/9011; `minio-init` cria os buckets privados `pulso` e `pulso-test`) · Por quê: a MinIO parou de publicar `minio/minio` e `minio/mc` no Docker Hub (pull negado); a imagem do Coolify é a mesma infra do D15 e traz o `mc` · Custo se errado: baixo (trocar a imagem).
- 2026-12-06 · M4-T2..T4 · Decisão: `file_path` de exames e anexos guarda a chave do storage; o arquivo sobe **antes** da tx (nada de I/O externo dentro dela), numa chave nova (`<exameId>_<aleatório>`), e sai do storage se a tx recusar; o antigo sai depois do commit; storage fora do ar → 503 `STORAGE_UNAVAILABLE` sem mudar o banco; download por stream só depois da checagem de acesso, com os mesmos cabeçalhos de caixa de areia; as URLs públicas das fotos (`/midia/<clínica>/img_*`) não mudaram e `/midia` só lê `clinics/<clínica>/site/` (`Cache-Control: public, max-age=86400`) · Por quê: D9 e a regra de tx da spec §4.1; o front e os sites publicados não mudam · Custo se errado: baixo.
- 2026-12-06 · M4 · Decisão: arquivos gravados em disco antes do M4 (instalações antigas) **não** são migrados; continuam só **legíveis** (e apagáveis) pelo caminho antigo dentro de `examesDir`, `midiaDir` e `<whatsappDir>/media`. Nada novo é gravado em disco fora do driver `local` · Por quê: fora do escopo do M4 (sem migração de dados); o SaaS começa vazio · Custo se errado: baixo (um script de cópia para o storage, se alguém precisar).
- 2026-12-06 · M4-REV · Decisão: o aceite `grep -rn "writeFileSync\|mkdirSync" server` sobra, além de `datasus.mjs` e `secrets.mjs`, em `db.mjs` (pasta do arquivo SQLite, sai com a M2-T7) e `whatsapp.mjs` (pasta da sessão do Baileys, sai no M5); o driver local usa `fs.promises` · Por quê: nenhum dos dois é arquivo de clínica no storage · Custo se errado: nenhum.
- 2026-12-06 · revisão M3b I1 · Decisão: a mensagem de entrada é gravada com a hora do provedor (`sentAt`: Meta `timestamp`, WAHA `timestamp`, Evolution `data.messageTimestamp`, Z-API `momment`, UAZAPI `message.messageTimestamp`; segundos ou ms) quando ela está entre 24 h atrás e 5 min à frente; sem ela, agora. O resumo do contato (`last_message_at`, `last_preview`) só anda para frente. A IA (e a regra automática) só respondem à entrada mais nova pelo `created_at` (`maisNova` no gancho) · Por quê: o grupo do pg-boss libera o contato enquanto um job está em retentativa · Custo se errado: baixo (duas mensagens no mesmo segundo do provedor desempatam pela gravação).
- 2026-12-06 · revisão M3b I2 · Decisão: `sus.sync` roda numa `worker_thread`; o `stop()` da fila (SIGTERM) termina a thread (gancho `jobs.aoParar`) e o job volta para retentativa (`retryLimit` 1, 60 s); falha da própria sincronização (sem pacote, FTP fora) termina o job com `{ falhou, message }` e a rota mostra `failed`, sem retentar · Por quê: a importação síncrona travava o worker inteiro por minutos · Custo se errado: baixo.
- 2026-12-06 · revisão M3b menores · Decisão: `wa_messages.hooks_at` (migração 20261206T1300) marca os ganchos feitos e a retentativa só refaz os sem marca; limitador com o relógio do banco no SQL (sem `now` injetado) e `housekeeping` de hora em hora (minuto 30) em vez de 03:30; `/api/ready` diz só `falhou` no corpo; a API só abre escrita no `sus.sqlite` sem schema completo (com `busy_timeout`); `stateless-smoke --processos` sobe processos `node server/entry.mjs`; `enqueue` com `singletonKey` manda de novo uma vez; índices `sessions(expires_at)` e `webhook_logs(created_at)` (migração 20261206T1400) · Por quê: itens da revisão · Custo se errado: nenhum.
- 2026-12-06 · integração A×M2 · Decisão: o driver de fila `memory` sai (a fila é só pg-boss); `createApp({ db })` sem `jobs` abre o pg-boss pela URL do próprio Db (`db.url`, novo campo do `createPgDb`) e fechar o `db` para a fila; `createAiService` exige `jobs` · Por quê: o SQLite saiu (M2-T7) e nenhum teste unitário precisava de um fake · Custo se errado: baixo (testes com `db` pronto instalam o schema `pgboss` no banco deles).
- 2026-12-06 · integração A×M2 · Decisão: o `jobId` do `sus.sync` devolvido à clínica é um ticket `<id>.<HMAC(clínica, id)>` (subchave do cofre, `assinar` em `secrets.mjs`); `GET /sus/sync/:jobId` com ticket de outra clínica, id cru ou assinatura forjada responde 404 · Por quê: a fila é global (singletonKey), mas o andamento não pode ser lido por quem não pediu; nada novo no banco · Custo se errado: baixo (todas as instâncias precisam da mesma `PULSO_SECRET_KEY`, o que já valia para as credenciais).

- 2026-12-06 · revisão M4 M8 · Decisão: índice novo em tabela grande, depois do go-live, é `CREATE INDEX CONCURRENTLY` fora de tx; como o runner aplica tudo numa tx (não aceita CONCURRENTLY), até a M12-T9 o índice vai por script manual antes do deploy e a migração do repositório usa `IF NOT EXISTS` com o mesmo nome · Por quê: `CREATE INDEX` comum trava escrita na tabela pelo tempo do build · Custo se errado: médio (um deploy que cria índice grande em tx para a escrita por minutos).

- 2026-12-06 · M5-T1 · Decisão: Evolution API fixada em `evoapicloud/evolution-api:v2.3.8` (profile `whatsapp` do `docker-compose.dev.yml`, Postgres próprio, cache local, sem Redis); o cliente (`server/wa/evolution-client.mjs`) foi conferido contra ela: header `apikey`, nome repetido = 403 "already in use" (`EVOLUTION_CONFLICT`), `delete` idempotente e assíncrono, `sendText` de instância desconectada segura a requisição por mais de 60 s (prazo de 30 s + delay no cliente) · Por quê: DUVIDAS Q5; erros tipados para a tela e a fila · Custo se errado: baixo (subir a versão e rodar `test/evolution-client.test.mjs` + o e2e da M5-T7).
- 2026-12-06 · M5-T2 · Decisão: o token do webhook por clínica (`pevo_` + 24 bytes aleatórios) vai só na URL do webhook da instância; o banco guarda só o `sha256` (`wa_connections.managed_token_hash`) e a conferência é em tempo constante (`timingSafeEqual` dos hashes); token novo a cada "Conectar" (o velho para de valer); o hash é gravado antes de falar com a Evolution · Por quê: segredo fora do banco e do log; sha256 basta para token aleatório de 192 bits · Custo se errado: nenhum.
- 2026-12-06 · M5-T2 · Decisão: provedores que a clínica vê: `PULSO_WA_PROVIDERS` (lista) manda; sem ela, `PULSO_SAAS=1` → `evolution_managed,meta`; instalação própria → todos, e o gerenciado só com `PULSO_EVOLUTION_URL`/`PULSO_EVOLUTION_API_KEY`; ativar um provedor fora da lista = 400 `PROVIDER_UNAVAILABLE`; o QR (`GET /qr`) só para quem gerencia a clínica · Por quê: spec D8; QR dá acesso ao número · Custo se errado: baixo.
- 2026-12-06 · M5-T3 · Decisão: a mídia em base64 da Evolution sai do corpo e vai para o storage já na rota do webhook (depois do token conferido), e o job `wa.inbound` leva só a chave; o parser de 40 MB do webhook só vale com o token gerenciado válido (sem ele, o limite de sempre); mensagem `fromMe` (respondida no celular) entra como saída "Celular" · Por quê: payload da fila pequeno; DoS limitado a quem tem o token · Custo se errado: baixo.
- 2026-12-06 · M5-T4 · Decisão: `wa.send` com 3 tentativas (5 s, 10 s), grupo por clínica (`groupConcurrency: 1`, um envio por instância por vez entre workers), `startAfter` na vez reservada (`managed_next_send_at = max(agora, vez anterior + intervalo)`, relógio do banco) e o worker ainda espera o intervalo desde `managed_last_send_at`; intervalo em `PULSO_WA_SEND_INTERVAL_MS` (padrão 1000); a mensagem aparece "enviando" (`queued`) e a última falha marca "não enviada" com o motivo (sem `*.dead`: o atendente reenvia) · Por quê: 1 msg/s por número reduz risco de banimento; a vez reservada mantém a ordem e o espaçamento com vários workers · Custo se errado: baixo (timeout depois de a Evolution aceitar pode duplicar uma mensagem na retentativa).
- 2026-12-06 · M5-T5 · Decisão: com `PULSO_SAAS=1` o Baileys não existe no processo: sem Map de sessões, sem retomar no boot (o `startServer` também confere `wa.baileysLigado`), `connect` do Baileys = 400 `PROVIDER_UNAVAILABLE`, e `baileys` sai dos provedores mesmo se `PULSO_WA_PROVIDERS` o listar; linha antiga com `provider = baileys` mostra o caminho novo · Por quê: sessão em memória/disco não escala nem sobrevive ao redeploy (spec D8) · Custo se errado: nenhum (instalação própria segue igual).
- 2026-12-06 · M5-T6 · Decisão: a conexão gerenciada ocupa um número do plano pela mesma regra da M7-T3 (`config_enc` preenchido): o `connectManaged` grava `{ evolution_managed: { instancia } }` em `config_enc` na tx do limite; apagar a instância (`wipe`), sair do gerenciado ou falhar o connect novo tira a marca; salvar credenciais de outro provedor (`saveConfig`) também passa pelo limite. A conexão que falhou na Evolution depois de criada continua contando até o `wipe` · Por quê: a regra da trilha B fica sem mudança (só o import troca) · Custo se errado: baixo (trocar `WA_CONFIGURADA`).
- 2026-12-06 · revisão M5a · Decisão: (I-1) a guarda de mídia do WhatsApp reagenda enquanto houver `wa.inbound` vivo com o arquivo; (I-2) eco `fromMe` casa com a saída sem `wa_id` do mesmo contato e texto nos últimos 10 min (grava o `wa_id`, sem duplicar e sem `onHumanReply`); (I-3) `wa.send` não retenta em `EVOLUTION_TIMEOUT` (status novo `uncertain`, "confira no celular", confirmado pelo eco), falha na hora com a instância fora de `open`, e o intervalo conta do fim do envio anterior; (I-4) concessão `managed_connect_until` (90 s, 409 `WA_CONNECT_IN_PROGRESS`) e token anterior aceito por 5 min (migração 20261206T1800); menores: limpeza marca `queued` > 10 min sem job vivo como não enviada (índice parcial, 20261206T1900), `fromMe` @lid pelo `remoteJidAlt`, `instance` obrigatório no webhook, base do webhook só da env em produção (503), provider muda só depois da Evolution e sair do gerenciado remove a instância, retentativa do `wa.send` não reserva a vez de novo (documentado), Radar conta contato só com `sent/delivered/read` (gerenciado: quando a fila confirma, gancho `onEnviada`), mídia repetida não sobe de novo · Por quê: revisão do M5a (Approved com ressalvas) · Custo se errado: baixo.
- 2026-12-06 · revisão M4 · Decisão: arquivo trocado ou apagado sai do storage pela fila `storage.del` (8 tentativas, fora do `drain` padrão) e o upload novo ganha uma guarda (`seSemUso`, 15 min) que só apaga se nenhuma linha apontar para a chave; `sus.sync` com `heartbeatSeconds: 60` e limpeza dos restos (`pulso-bdsia-*`, `.part-N` com mais de 1 h) antes de cada sync; `/api/ready` e o boot conferem o storage (`check()`: HEAD no bucket, que pede `s3:ListBucket`); em produção `PULSO_STORAGE` é obrigatório; a rota de mídia do WhatsApp responde com `Content-Security-Policy: default-src 'none'; sandbox` · Por quê: itens I1/I2/M1-M9 da revisão do M4 · Custo se errado: baixo.

## Log de execução

- 2026-12-05 · M0-T1 · concluída · `530e29a` · DATASUS vira SKIP sem base; o 404 do "Demo por função" era dependência da base (routes-sus 404 sem CID). Revisão aprovada, 4 achados menores no ledger do SDD.
Formato: `AAAA-MM-DD HH:MM · tarefa · estado · commit/branch · nota curta`

- 2026-12-05 · planejamento · concluído · (sem commit) · spec, plano M0+M1, backlog, dúvidas e guia de retomada criados.
- 2026-12-05 · M0-T4 · concluída · `30cb638` · marca Bio Leitura (logo, ícone, textos ao paciente). Os textos jurídicos ainda descrevem o software aberto (reescrita na M10-T7). Revisão aprovada.
- 2026-12-05 · M0-REV · concluído · `saas/m0` · portão verde. A revisão do branch vai para a M1-T10, e PR/push aguardam a autorização do Davi.
- 2026-12-05 · M1-T1 · concluída · `1f0c008` `ef95115` `f3c3790` · adaptador `wrapSqlite` (server/data/db.mjs) com trava, ALS e handle por tx; `.gitignore` libera `server/data/`. Duas rodadas de correção (deadlock e handle vazado); revisão (opus) aprovada.
- 2026-12-05 · M1-T2 · concluída · `e0d7416` · createApp e getDb entregam o Db embrulhado (sem embrulhar duas vezes). Revisão aprovada.
- 2026-12-05 · M1-T3 · concluída · `b1b86b4` `577fd17` · helpers compartilhados assíncronos; createApp virou async; dispatchWebhookEvent fica fire-and-forget e nunca rejeita (vira fila na M3-T2). Revisão (opus) pediu correção: scripts/usuario.mjs com Db embrulhado e touchProblemFromNote atômico. Re-revisão aprovada.
- 2026-12-05 · M1-T1b · Decisão: `tx` aninhada passa a usar SAVEPOINT em vez de lançar · Por quê: helpers transacionais (touchProblemFromNote, reserva, pagamento) serão chamados dentro de outras transações; SQLite e Postgres suportam savepoint · Custo se errado: baixo.
- 2026-12-05 · M1-T1b · concluída · `809a43e` `82ef797` `6ce2162` `5bf3cac` · savepoints aninhados. Revisão (opus) em 3 rodadas: descendentes cancelados quando o topo termina, escrita do pai espera o filho aberto (fila só com filho ativo), filho não aguardado é desfeito, deadlock residual documentado na spec §4.1. Duas pendências menores passam para a M2-T1.
- 2026-12-05 · M1-T4 · concluída · `fdfaee2` `6b732ab` · auth.mjs assíncrono (47 chamadas), middlewares async, `/setup` em `db.tx` com recontagem. Revisão (opus) sem `await` esquecido; pediu teste de corrida significativo: no SQLite tudo roda em microtasks, então testes de corrida usam o wrapper `comLatencia` (test/auth-async.test.mjs) e passam por mutation check. Re-revisão aprovada.
- 2026-12-05 · M1-T5 · concluída · `666508e` `8295ee0` `0d90da8` · helpers de agenda/crescimento async; as três reservas (pública, reagendamento, API v1) checam e gravam no mesmo `db.tx`; testes de corrida com latência (20→1×201) e mutation check. Revisão (opus) achou paciente duplicado na API v1 com sinal Pix (busca fora da tx); corrigido com nova busca dentro da tx. Pendências: slug na G2, reagendamento na G3.
- 2026-12-05 · M1-T6 · concluída · G1-G6 em worktrees paralelas, integrados em sequência (`fb109cb` `bc5acd9` `406c2ee` `6e15bd8` `6a002ce` `34e7214`) e integração `31cc722`..`7dee2b1` · todas as rotas no `Db` assíncrono; chamadas legadas 794 → 107 (74 do datasus, o resto `ensure*`/DDL na allowlist até a M1-T9); cada grupo com revisão (opus nos de concorrência), correções de regressões de atomicidade e testes de corrida com mutation check. unit 78/78, e2e 43/4/0.
- 2026-12-05 · M1-T8 · concluída · `6c1fa2c` · mapa do estado em memória (19 itens); lacuna `setupToken` anotada antes da M6-T3.
- 2026-12-05 · M1-T7 · concluída · `80557c5` · run-tests, popular-3-meses e usuario no `Db` assíncrono (173 chamadas legadas → 0). Revisão confirmou contagem de asserts idêntica e que mutações no servidor quebram o e2e.
- 2026-12-05 · M1-T9 · concluída · `d8ed7ed` · `wrapSqlite` sem `prepare`/`exec` (só `raw` para DDL de boot); `ensure*` recebem `db.raw`; `ensureProblemSchema` e a tabela de origem passaram a rodar no boot (antes rodavam por requisição); allowlist só com o datasus. Revisão aprovada.
- 2026-12-06 · M2 · concluído · `saas/m2` · Postgres 17 (dev 5434), migrações com baseline, dialeto portátil, app só em Postgres, travas por recurso (D20) com 51 testes de corrida e mutation checks, suíte de isolamento (vazamentos corrigidos), SQLite fora do banco principal, perf em `docs/saas/perf-m2.md` (M12-T7/T8). unit 153/153, e2e 43/4/0.
- 2026-12-06 · M3-T1 · concluída · `dac7ef0` · `server/jobs/boss.mjs` (createBoss, createJobs pgboss/memory, QUEUES, drain), `server/worker.mjs`, `server/entry.mjs` (PULSO_ROLE all/api/worker/migrate), `npm start` → entry, `npm run worker`. test/jobs.test.mjs.
- 2026-12-06 · M3-T2 · concluída · `5dd325d` · `webhook.deliver` (5 tentativas, backoff exponencial); "falha temporária é retentada" verde no SQLite e no Postgres; o teste de SSRF do run-tests agora também espera o job.
- 2026-12-06 · M3-T3 · concluída · `1b6bcc2` · migração 20261206T1000 (`ai_ticket`, `last_away_at`), Maps saem de ai.mjs, `ai.reply` com startAfter; "duas mensagens dentro do debounce geram uma resposta" com duas instâncias no Postgres.
- 2026-12-06 · M3-T4 · concluída · `0289b91` · webhook enfileira `wa.inbound`; teste com API (`role: api`) e worker (`role: worker`) separados no Postgres; gateways do run-tests verdes esperando a fila.
- 2026-12-06 · M3-T5 · concluída · `86d5af0` · migração 20261206T1100 `rate_limits`; limitador no banco (login, setup, demo, chave de API); "dois apps no mesmo banco somam as tentativas" verde no Postgres e no SQLite.
- 2026-12-06 · revisão M3a · corrigida · `47b2bc2` `2245e7a` `1a13bd9` `8c745a3` · I1 (wa.inbound por contato, regra pela fila), I2 (falha logada, dead letter, 10 tentativas), I3 (só SSRF desiste), menores 1-8 (ver M3b-report).
- 2026-12-06 · M3-T6 · concluída · `128a463` · migração 20261206T1200 `conversation_viewers`; Map removido de atendimento.mjs; "quem está vendo" com dois apps no mesmo banco.
- 2026-12-06 · M3-T7 · concluída · `3382b5e` · `sus.sync` exclusiva, 202 + acompanhamento, cron dia 5, API lê `sus.sqlite` em somente leitura; tela do Radar SUS acompanha o job. Importação real SKIP sem base DATASUS.
- 2026-12-06 · M3-T8 · concluída · `27e4710` · `housekeeping` 03:30 America/Sao_Paulo; teste com dados vencidos e vigentes; resultado do handler guardado no job (pg-boss).
- 2026-12-06 · M3-T9 · concluída · `3142aa4` · `/api/ready`; profile `stack` no compose de dev (migrate, api ×2, worker, Caddy round-robin, volume `data/` compartilhado); `scripts/stateless-smoke.mjs` (50 req, 0 erros, job pelo worker); reserva concorrente aguarda a M2-T5 na integração; `estado-em-memoria.md` conferido.

- 2026-12-06 · M4-T1 · concluída · `f70133b` · `server/storage/` (local + s3 SigV4), MinIO no profile `storage`, `test/storage.contract.test.mjs` (local sempre; s3 com `PULSO_TEST_S3_ENDPOINT`, verde contra o MinIO).
- 2026-12-06 · revisão M3b · corrigida · `7b31884` `b45e74f` `fa6166d` `c6fa169` `d7fd980` `f33d2a7` `12e0f5a` `f7a1b7f` `e78bf92` · I1 (hora do provedor), I2 (sus.sync em thread), menores 1-7 (ver M4-report).
- 2026-12-06 · M4-T2 · concluída · `a78b024` · exames e anexos pelo storage, upload fora da tx, stream com checagem de acesso, 503 com storage fora; `test/arquivos-storage.test.mjs`.
- 2026-12-06 · M4-T3 · concluída · `bbac4c4` · fotos do site em `clinics/<id>/site/`, `/midia` público só desse prefixo com cache de 1 dia; `test/midia-storage.test.mjs`.
- 2026-12-06 · M4-T4 · concluída · `73efb02` · mídia do WhatsApp pelo storage (`openMedia`), rota por stream; `test/wa-midia-storage.test.mjs` (local e MinIO); e2e inteiro verde também com `PULSO_STORAGE=s3` no MinIO.
- 2026-12-06 · integração A×M2 · concluída · merge de `saas/m2` (`ee8a029`) em `saas/m4` · fila só pg-boss, ramos SQLite fora, ticket assinado no `sus/sync/:jobId`, isolamento 181/182, reserva concorrente da prova sem estado = 1; unit 216/0/4 skip/0 todo, e2e 43/4/0 (2 rodadas).
- 2026-12-06 · revisão M4 · corrigida · `0842076` `ad15f7b` `d568f9f` `e793d03` `1f59c26` `c355b51` `0382d97` `9973e76` `08cd8b2` `fd98ffc` `ecef234` `126c9ff` · I1 (hora da entrada nunca antes da última saída), I2 (teste da trava do exame), M1-M9 e nit (ver M5a-report).
- 2026-12-06 · M5-T1 · concluída · `a812eef` · cliente Evolution v2.3.8 com erros tipados; Evolution real no profile `whatsapp` (create, connect/QR, state, logout, delete conferidos); `test/evolution-client.test.mjs` contra a Evolution falsa.
- 2026-12-06 · M5-T2 · concluída · `29a505b` · provedor `evolution_managed`, migração 20261206T1600, rotas connect/qr/disconnect, QR em `AdminConexoes.tsx` (polling 3 s), token só como hash; `test/whatsapp-gerenciado.test.mjs`.
- 2026-12-06 · M5-T3 · concluída · `4fb04a1` · `MESSAGES_UPSERT`/`CONNECTION_UPDATE`/`QRCODE_UPDATED` normalizados, mídia para o storage, 12 fixtures em `test/fixtures/evolution/` (conexão e QR capturados da real).
- 2026-12-06 · M5-T4 · concluída · `7db9c49` · `wa.send` (1 msg/s por instância, 3 tentativas), migração 20261206T1700; "10 envios seguidos respeitam o intervalo" verde.
- 2026-12-06 · M5-T5 · concluída · `f67e6b4` · Baileys fora do SaaS; `test/whatsapp-saas-baileys.test.mjs` sobe o servidor real em processo filho e confere que a biblioteca nem é importada.
- 2026-12-06 · M5-T6 · concluída · `9b1fbb4` `d616630` · gancho do limite na tx da conexão; `test/whatsapp-limite.test.mjs` (corrida falha com o limite fora da tx).
- 2026-12-06 · revisão M5a · corrigida · `59724d0` `234c763` `1c92b34` `2b0a52e` `e7548ca` `39bfb66` `fe1a9ec` `253d5cd` `f609f16` `2a40ad1` `b8386c2` `4eadd45` `51112dd` · I-1..I-4 e menores 1-9 (ver M5b-report).
- 2026-12-06 · M5-T7 · concluída (sem celular) · `d9f5238` · smoke da Evolution real verde, runbook `docs/saas/runbooks/whatsapp.md`; checklist com celular pendente para o Davi.
