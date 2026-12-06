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

- [ ] **M3-T1: pg-boss e worker.**
  Arquivos: `server/jobs/boss.mjs` (`createBoss(databaseUrl): Promise<PgBoss>`, `QUEUES` constante), `server/jobs/handlers/*.mjs`, `server/worker.mjs` (registra os handlers, encerra limpo com SIGTERM), `package.json` (`"worker": "node server/worker.mjs"`, dependência `pg-boss`).
  Interface: `enqueue(name: string, data: object, opts?): Promise<string>`, exportado por `server/jobs/boss.mjs` e usado pela API.
  Aceite: `test/jobs.test.mjs`, com `"job enfileirado pela API é processado pelo worker"` (worker no mesmo processo de teste).
- [ ] **M3-T2: webhooks pela fila.** dep: M3-T1. `dispatchWebhookEvent` enfileira `webhook.deliver`, um por hook. O handler chama `deliverWebhook` com 5 tentativas e backoff exponencial. Aceite: o teste de webhook do run-tests continua verde (esperando o job) e um teste novo `"falha temporária é retentada"` passa.
- [ ] **M3-T3: debounce da IA pela fila.** ‖ M3-T2. dep: M3-T1. Migração: `wa_contacts.ai_ticket INTEGER NOT NULL DEFAULT 0` e `wa_contacts.last_away_at TEXT`. Remover os Maps `turns`/`lastAway` (`ai.mjs:248-249`). Aceite: `"duas mensagens dentro do debounce geram uma resposta"`.
- [ ] **M3-T4: entrada do WhatsApp pela fila.** dep: M3-T3. `POST /api/public/whatsapp/:clinicId/webhook` valida, enfileira `wa.inbound` e responde 200 em menos de 100 ms. O worker processa (gravar, distribuir, IA). Aceite: os testes de gateway do run-tests verdes.
- [ ] **M3-T5: rate limit no Postgres.** ‖ M3-T2. Migração `rate_limits`. `createRateLimiter({ db })` com a mesma interface `check/hit`, feito com `INSERT ... ON CONFLICT DO UPDATE` atômico. Aceite: `"dois apps no mesmo banco somam as tentativas"`.
- [ ] **M3-T6: presença no Postgres.** ‖ M3-T2. Migração `conversation_viewers`. Remover o Map de `atendimento.mjs:88`, com TTL de 60 s. Aceite: o teste de "quem está vendo" do run-tests verde com dois apps.
- [ ] **M3-T7: DATASUS pela fila.** ‖ M3-T2. `POST /api/admin/sus/sync` enfileira `sus.sync` (`singletonKey`) e responde 202 com o id do job. `GET /api/admin/sus/sync/:jobId` informa o andamento. Cron mensal no dia 5. A API abre `sus.sqlite` em somente leitura. Aceite: teste com pacote fixture pequeno (ou SKIP sem base, igual à M0-T1).
- [ ] **M3-T8: limpeza agendada.** dep: M3-T5, M3-T6. Cron diário às 03:30 (America/Sao_Paulo) que apaga sessões expiradas, `rate_limits` antigos, viewers e `webhook_logs` com mais de 90 dias. Aceite: teste do handler com dados vencidos e vigentes.
- [ ] **M3-T9: `/api/ready` e prova de API sem estado.** dep: todas as anteriores. `/api/ready` checa o Postgres (`SELECT 1`) e o pg-boss. `docker-compose.dev.yml` ganha `api` ×2, `worker` e um `caddy` dev com balanceamento. Aceite: `scripts/stateless-smoke.mjs` faz login, 50 requisições alternando instâncias e uma reserva concorrente, com 0 erros. `grep -n "new Map()" server/*.mjs` sem estado entre requisições (conferir contra `docs/saas/estado-em-memoria.md`, menos o Baileys, que sai no M5).
- [ ] **M3-REV:** portão do marco.

## M4: Arquivos em object storage (trilha A)

- [ ] **M4-T1: interface de storage.**
  Arquivos: `server/storage/index.mjs` (`createStorage(env): Storage`), `server/storage/local.mjs`, `server/storage/s3.mjs` (`@aws-sdk/client-s3`), `docker-compose.dev.yml` (+ MinIO).
  Interface: `Storage = { put(key, buf, {contentType}): Promise<void>, getStream(key): Promise<{stream, contentType, size}>, del(key): Promise<void>, exists(key): Promise<boolean> }`. Chaves no formato `clinics/<clinicId>/<area>/<id>.<ext>`.
  Aceite: `test/storage.contract.test.mjs`, os mesmos casos nos dois drivers (local e MinIO).
- [ ] **M4-T2: exames e anexos.** ‖ M4-T3 e M4-T4. dep: M4-T1. `fila.mjs:757` e `:821` passam a usar o storage. O download faz stream pela API com a checagem de acesso atual, e a verificação de magic bytes continua. Aceite: os testes de exames e anexos verdes, e nenhum `writeFileSync` em `fila.mjs`.
- [ ] **M4-T3: mídia do site.** dep: M4-T1. `midia.mjs` passa a usar o storage, com rota pública de leitura `Cache-Control: public, max-age=86400` só para o prefixo `site/`. Aceite: os testes de mídia verdes.
- [ ] **M4-T4: mídia do WhatsApp.** dep: M4-T1. `whatsapp.mjs:573` (`mediaFilePath`) passa a usar o storage. Aceite: os testes de gateway com mídia verdes.
- [ ] **M4-REV:** portão + `grep -rn "writeFileSync\|mkdirSync" server` só em `datasus.mjs` e `secrets.mjs` (que vai para env/secret no M9).

## M5: WhatsApp gerenciado com Evolution API (trilha A)

- Nota da M1-T6.G6: handlers pré-existentes do Baileys sem tratamento de erro (`fs.rmSync` fora de try em `connection.update`; `creds.update` → `saveCreds` sem catch) podem gerar rejeição não tratada. Resolver quando o Baileys sair.

- [ ] **M5-T1: cliente Evolution.**
  Arquivos: `server/wa/evolution-client.mjs`, `test/evolution-client.test.mjs` (servidor falso).
  Interface: `createEvolutionClient({ baseUrl, apiKey, fetchImpl })` com `createInstance(name, webhookUrl)`, `connect(name) → {qrBase64, pairingCode}`, `state(name) → 'open'|'close'|'connecting'`, `logout(name)`, `remove(name)`, `sendText(name, number, text)` e `sendMedia(name, number, {mediatype, mimetype, base64, fileName, caption})`. Versão do Evolution fixada em `docker-compose.dev.yml` (DUVIDAS Q5).
  Aceite: testes de contrato contra o servidor falso, com payloads reais capturados na M5-T7.
- [ ] **M5-T2: provedor `evolution_managed`.** dep: M5-T1.
  `WA_PROVIDERS.evolution_managed`, sem campos para a clínica. Config da plataforma: `PULSO_EVOLUTION_URL` e `PULSO_EVOLUTION_API_KEY`. `PULSO_WA_PROVIDERS` (padrão no SaaS: `evolution_managed,meta`) filtra o que a clínica vê.
  Rotas: `POST /api/admin/whatsapp/connect` (cria a instância `pulso_<clinicId>` + webhook com token), `GET /api/admin/whatsapp/qr` e `POST /api/admin/whatsapp/disconnect`. A tela `AdminConexoes.tsx` mostra o QR (polling a cada 3 s) e o status.
  Aceite: teste de integração com o servidor falso.
- [ ] **M5-T3: normalizar a entrada.** dep: M5-T2. `MESSAGES_UPSERT`, `CONNECTION_UPDATE` e `QRCODE_UPDATED` viram o modelo `wa_messages`/`wa_connections`. A mídia em base64 vai para o storage. Aceite: fixtures reais em `test/fixtures/evolution/*.json`, com testes de cada evento.
- [ ] **M5-T4: envio pela fila `wa.send`.** dep: M5-T2. 1 mensagem/s por instância (`singletonKey` + `startAfter`), 3 tentativas. Aceite: `"10 envios seguidos respeitam o intervalo"`.
- [ ] **M5-T5: Baileys desligado no SaaS.** dep: M5-T2. Com `PULSO_SAAS=1`: sem `resumeSavedSessions` no boot e sem o provedor `baileys`. Remover o Map `sessions` do caminho SaaS. Aceite: `grep` + teste de boot em modo SaaS.
- [ ] **M5-T6: limite `whatsapp_numbers`** (o gancho; a regra entra na M7-T3).
- [ ] **M5-T7: e2e real em dev.** Evolution no compose dev, conexão por QR com um número de teste, envio e recebimento, captura dos fixtures e runbook `docs/saas/runbooks/whatsapp.md` (instância travada, reconectar, banimento).
- [ ] **M5-REV:** portão do marco.

## M6: Contas, cadastro, e-mail e superadmin (trilha B)

- [x] **M6-T1: migração de contas.** Tabelas `accounts`, `platform_admins`, `platform_audit`, `impersonations`, `auth_tokens`, `email_outbox` (spec §5). `clinics.account_id` em duas etapas (expand: nulo + backfill de uma conta por dono atual; contract: `NOT NULL`). Aceite: migração idempotente + teste do backfill.
- [x] **M6-T2: e-mail transacional.** ‖ M6-T1.
  Arquivos: `server/email/index.mjs` (`sendEmail({to, template, data}): Promise<void>`, que grava em `email_outbox` e enfileira `email.send`), `server/email/templates/*.mjs` (`verificar-email`, `redefinir-senha`, `convite-equipe`, `trial-acabando`, `pagamento-atrasado`, `somente-leitura`), driver `smtp` (nodemailer) e driver `outbox` (testes).
  Aceite: teste de cada template renderizando (assunto + texto + HTML) e do envio pelo driver outbox.
- Nota da M1-T8: `setupToken` (`security.mjs:54`) é gerado por instância; com 2+ réplicas cada uma mostra um código diferente. Até a M6-T3 desligar o `/api/auth/setup` no SaaS, fixar `PULSO_SETUP_TOKEN` por env no deploy (M9a). Mapa completo em [estado-em-memoria.md](estado-em-memoria.md).

- [x] **M6-T3: cadastro aberto.** dep: M6-T1, M6-T2. `POST /api/auth/signup` com `{name, email, password, clinicName, captchaToken}`: captcha (DUVIDAS Q15, padrão Turnstile, desligado em teste), rate limit, e numa `tx` cria user + account(trial, `trial_ends_at` = agora + `PULSO_TRIAL_DIAS`) + clinic(slug único) + member owner. Depois manda o e-mail de verificação. Com `PULSO_SAAS=1`, `/api/auth/setup` responde 404 e o `setup` não adiciona mais o dono em todas as clínicas. Tela `src/pages/Cadastro.tsx`.
  Aceite: testes de sucesso, e-mail duplicado (409), captcha inválido (400) e 20 cadastros simultâneos com o mesmo slug gerando slugs únicos.
- [x] **M6-T4: verificar e-mail e redefinir senha.** dep: M6-T3. `auth_tokens` com hash, validade de 24 h (verificação) e 1 h (redefinição), uso único. Rotas `POST /api/auth/verify-email`, `POST /api/auth/forgot` (resposta igual exista ou não o e-mail) e `POST /api/auth/reset`. Telas correspondentes. Aceite: testes de token expirado, reutilizado e válido. A redefinição derruba as outras sessões.
- [x] **M6-T5: Modo Agência dentro da conta.** dep: M6-T1. `/agency/clinics*` cria e clona só dentro da conta do usuário, e só o owner da conta pode. Ponto de checagem `assertLimit(accountId, 'clinics')` (a regra real vem na M7-T3). Aceite: teste de que o owner da conta A não cria clínica na conta B, e de que um membro não-owner recebe 403.
- [x] **M6-T6: autenticação da plataforma com TOTP.** ‖ M6-T3. `server/platform/auth.mjs` com `requirePlatformAdmin(role?)`. TOTP RFC 6238 com `node:crypto` (`totpGenerate(secret, t)`, `totpVerify(secret, code, window=1)`), com segredo cifrado no cofre. Fluxo de cadastro do TOTP no primeiro acesso, e a sessão ganha `platform_mfa_at` (validade de 12 h). CLI `scripts/superadmin.mjs --email x --role owner`. Aceite: testes com os vetores do RFC 6238, a rota de plataforma sem MFA respondendo 401 e um membro de clínica respondendo 403.
- [x] **M6-T7: API do superadmin.** dep: M6-T6. Router `server/platform/routes.mjs` em `/api/platform`:
  - `GET /overview` (contas por status, trials vencendo em 7 dias, MRR estimado)
  - `GET /accounts?q=&status=&page=` e `GET /accounts/:id` (clínicas, uso, assinatura, eventos)
  - `POST /accounts/:id/suspend|reactivate|extend-trial|change-plan`, com `reason` obrigatório
  - `PUT /accounts/:id/overrides` (features e limites)
  - `GET /audit`
  - `GET /system` (filas do pg-boss: pendentes, falhas; instâncias do Evolution: status)
  Tudo grava em `platform_audit`. Aceite: testes por rota (permissão, efeito e auditoria).
- [x] **M6-T8: UI do superadmin.** dep: M6-T7. `/superadmin` com shell próprio (`src/superadmin/Shell.tsx`) e páginas lazy em `src/superadmin/pages/`: `VisaoGeral`, `Contas`, `Conta`, `Planos` (UI pronta para a M7-T1), `Cobranca`, `Auditoria`, `Sistema`. Cliente `src/lib/api-platform.ts`. Seguir `DESIGN.md`. Aceite: `npm run typecheck` e navegação manual por todas as páginas com dados do seed.
- [x] **M6-T9: impersonação de suporte.** dep: M6-T7. `POST /api/platform/impersonate {clinicId, reason}` cria uma sessão de 30 min com acessos `recepcao` e o redator clínico ativo, e a UI mostra uma faixa "Suporte acessando". O owner vê o histórico em "Minha conta". Aceite: testes de que o prontuário vem redigido, de que a sessão expira e de que tudo fica auditado.
- [x] **M6-T10: tela "Minha conta" no painel da clínica.** dep: M6-T1. Dados da conta, clínicas da conta, histórico de acesso do suporte e espaço para a assinatura (M7-T5). Aceite: typecheck + teste manual.
- [ ] **M6-REV:** portão + `/security-review`.

## M7: Planos e cobrança com Asaas (trilha B)

- [x] **M7-T1: catálogo de planos.** Migração `plans` + seed de 3 planos placeholder (DUVIDAS Q6) com `features_json`/`limits_json`. CRUD em `/api/platform/plans` e a página `Planos`. Aceite: testes do CRUD e de que um plano com assinatura ativa não pode ser apagado (só desativado).
- [x] **M7-T2: direitos (entitlements).** dep: M7-T1. `server/billing/entitlements.mjs` com `getEntitlements(db, accountId): Promise<{status, features: Set<string>, limits: Record<string, number>, readOnly: boolean}>` (plano + overrides + status). Middlewares `requireFeature(key)` e `enforceWriteAccess`, todos fail-closed. Mapa rota → feature em `server/billing/feature-map.mjs`. Aceite: testes por status (trial, active, overdue, read_only, suspended, cancelled), por feature desligada (403 `FEATURE_NOT_IN_PLAN`), por somente leitura (POST dá 423 `ACCOUNT_READ_ONLY` e GET dá 200) e por erro interno (nega).
- [x] **M7-T3: limites.** dep: M7-T2. `assertLimit(db, accountId, key)` nos pontos de criação: clínica, profissional, membro, número de WhatsApp e storage (soma em `storage_usage`, ou calculada). Aceite: um teste por limite.
- [x] **M7-T4: cliente Asaas.** ‖ M7-T2. `server/billing/asaas.mjs` com `createCustomer`, `createSubscription`, `updateSubscription`, `cancelSubscription` e `listPayments`. Usa `ASAAS_API_KEY` e `ASAAS_ENV=sandbox|production`. Porta o padrão do Bio Leitura (cartão informado na fatura do Asaas, não no app). Aceite: testes contra um servidor falso.
- [x] **M7-T5: checkout.** dep: M7-T4, M6-T10. Tela "Assinatura": escolher plano, criar cliente e assinatura no Asaas e mostrar o link da fatura. Trocar de plano = `updateSubscription`. Aceite: e2e no sandbox do Asaas (manual, documentado).
- [x] **M7-T6: webhook do Asaas.** dep: M7-T4. `POST /api/public/billing/asaas`: valida o token (`ASAAS_WEBHOOK_TOKEN`), grava `billing_events` (`event_id` único, então evento repetido é ignorado) e aplica a máquina de estados da spec §6.3. Aceite: tabela de testes cobrindo **todas** as transições, inclusive evento repetido, evento fora de ordem (um `OVERDUE` antigo depois de `CONFIRMED` não rebaixa) e conta desconhecida.
- [x] **M7-T7: crons de cobrança.** dep: M7-T6. Diário às 08:00: e-mail de trial acabando (D-3 e D-0), trial vencido vira `read_only`, carência vencida vira `read_only`, reconciliação com `listPayments`, e cancelado + N dias agenda `tenant.export` e `tenant.purge` (M10). Aceite: testes dos handlers com relógio injetado.
- [x] **M7-T8: interface da cobrança.** dep: M7-T2. Faixas (dias de trial, pagamento atrasado, somente leitura), botões desabilitados em somente leitura, site público com "temporariamente indisponível" quando a conta não está ativa, e a página `Cobranca` no superadmin. Cliente `src/lib/api-billing.ts`. Aceite: typecheck + teste manual por status (usar o superadmin para forçar).
- [ ] **M7-REV:** portão + `/security-review`.

## M8: Domínios e links públicos por clínica (trilha B, depois do M7)

- [x] **M8-T1: classificar o host.** `PULSO_ROOT_DOMAIN`, `PULSO_APP_HOST`. Middleware `classifyHost(req) → {kind: 'app'|'clinic'|'custom'|'root', clinic?}`. Aceite: testes por tipo de host, incluindo host desconhecido (404) e slug inexistente (404).
- [x] **M8-T2: domínio próprio.** dep: M8-T1. Migração `clinic_domains`. API `POST/DELETE /api/admin/domains` e `POST /api/admin/domains/:domain/verify` (TXT `_pulso.<domínio>` = token). UI no Estúdio do Site. Aceite: testes com resolvedor DNS injetado.
- [x] **M8-T3: configuração dinâmica do Traefik (spec D14).** dep: M8-T2. Job `domains.sync` (disparado ao ativar ou remover um domínio, e por um cron a cada 10 min) gera `bioleitura-dominios.yaml` com um router por domínio ativo: `Host(\`dominio\`)`, entrypoint `https`, `tls.certResolver: letsencrypt` e o service da API. A escrita é atômica (arquivo temporário + rename) em `PULSO_TRAEFIK_DYNAMIC_DIR` (volume `/data/coolify/proxy/dynamic` montado só no worker). Interface: `renderTraefikDomains(domains: {domain: string}[], serviceUrl: string): string`. Aceite: teste de snapshot do YAML e teste da escrita atômica. A emissão real do certificado num domínio de teste fica na M9a-T4.
- [x] **M8-T4: `publicOriginFor(clinic)`.** dep: M8-T1. Substitui `origemPublica` em todos os links (confirmar, triagem, proposta, Pix, ICS, TV, mensagens de WhatsApp). Ordem: domínio ativo, depois `https://<slug>.<raiz>`. Aceite: `grep -rn "origemPublica" server` resulta em 0, e testes dos links por clínica.
- [x] **M8-T5: SPA por host.** dep: M8-T1. A landing descobre a clínica por `GET /api/public/site` (resolvida pelo host). O painel (`/admin`, `/superadmin`) só abre em `app.<raiz>` (em outro host, redireciona). Confirmar, triagem, proposta e TV funcionam no host da clínica. Aceite: testes de rota + teste manual com hosts locais (`*.localhost`).
- [x] **M8-T6: site da plataforma.** dep: M8-T5. Página raiz com venda, planos públicos (`plans.public = 1`), link para o cadastro, termos e privacidade da plataforma. O texto é placeholder (DUVIDAS Q2/Q16). Aceite: typecheck + teste manual.
- [x] **M8-T7: cookies, CORS e CSRF por host.** dep: M8-T5. Cookie de sessão host-only em `app.<raiz>`, CSRF aceitando só a origem do app, e `/api/public` funcionando na mesma origem em cada host. Aceite: testes de CSRF entre hosts e `/security-review`.
- [ ] **M8-T8: host próprio para o superadmin.** dep: M8-T7. `/superadmin` e `/api/platform` só em `admin.<raiz>` (`PULSO_PLATFORM_HOST`), com cookie de sessão da plataforma próprio (host-only, separado do `pulso_session` do painel) e CSRF aceitando só essa origem; nos outros hosts, 404. Origem: revisão de segurança da M6b (Minor 7), para que um XSS no painel da clínica não alcance a sessão da plataforma. Aceite: testes por host (cookie do painel não abre `/api/platform`, e vice-versa).
- [ ] **M8-REV:** portão (testes locais com `*.localhost`). Certificados de domínio próprio e de subdomínio são testados na M9a-T4.

## M9a: Infra base e staging (depois do M10; infra por último)

> A VPS já tem Coolify (2 vCPU, 8 GB, 100 GB NVMe). Tarefas que mexem na VPS ou no painel do Coolify são **operações fora do repositório**: o agente prepara os arquivos e o runbook, e o Davi (ou o agente, com autorização explícita) aplica.

- [ ] **M9a-T1: conferir a VPS e o Coolify.** Runbook `docs/saas/runbooks/vps-coolify.md`: versão do Coolify, ssh só com chave, ufw (22, 80, 443 e a porta do painel do Coolify restrita), unattended-upgrades e o que mais já roda na VPS (RAM livre real). Aceite: runbook preenchido com a saída de `free -h`, `df -h`, `docker ps` e a versão do Coolify.
- [ ] **M9a-T2: imagem.** `Dockerfile` multi-stage, usuário não-root e `server/entry.mjs` escolhendo o papel por `PULSO_ROLE=api|worker|migrate`. `HEALTHCHECK` em `/api/ready`. Aceite: `docker build` + `docker run` local nos três papéis.
- [ ] **M9a-T3: recursos no Coolify.** Projeto "Bio Leitura" com o ambiente `production`, contendo: PostgreSQL 17 (recurso de banco, com parâmetros conforme o orçamento), aplicação `api` (Docker Image do GHCR, healthcheck `/api/ready`, pre-deployment `PULSO_ROLE=migrate`, domínio `app.<raiz>`), aplicação `worker` (mesma imagem, `PULSO_ROLE=worker`, sem domínio, volume `/data/coolify/proxy/dynamic`) e o serviço Evolution API (database `evolution` separado). **Orçamento de RAM** em `docs/saas/orcamento-ram.md`, com limite por container (Coolify ~1 GB, Postgres 1,5 GB, api 512 MB, worker 512 MB, Evolution 2 GB, staging 1,5 GB, folga 1 GB). Aceite: tudo de pé com `/api/ready` respondendo 200.
- [ ] **M9a-T4: certificados.** Traefik do Coolify com DNS challenge Cloudflare para `*.<raiz>` (wildcard) e HTTP challenge para os domínios próprios (M8-T3). Aceite: certificado emitido em staging para o app, um subdomínio e um domínio de teste (inclui a validação real da configuração dinâmica gerada pela M8-T3).
- [ ] **M9a-T5: segredos.** Variáveis de ambiente marcadas como secretas no Coolify (`DATABASE_URL`, `PULSO_MASTER_KEY`, Asaas, SMTP, Evolution, S3, Cloudflare). `.env.production.example` sem valores. Aceite: `grep` no repositório sem segredo e o app lendo as variáveis.
- [ ] **M9a-T6: staging.** Ambiente `staging` no mesmo projeto do Coolify (DUVIDAS Q11), com banco próprio, limites baixos, Asaas sandbox e Evolution compartilhado com prefixo de instância `stg_`. Aceite: staging acessível em `staging.<raiz>`.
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
- [ ] **M10-T4: offboarding.** dep: M10-T3. Cancelado, depois N dias de leitura (DUVIDAS Q7), depois aviso final, depois `tenant.purge` com dry-run, respeitando a retenção do prontuário decidida em DUVIDAS Q16, e com auditoria. O handler de `tenant.purge` respeita `dryRun` (o cron da M7-T7 enfileira com `dryRun: true`) e relê o status da conta antes de apagar (conta reativada não é apagada). O cron marca o ensaio com `cron:purge:dry:<conta>:<cancelled_at>`; o purge real usa `cron:purge:<conta>:<cancelled_at>` (revisão M7b, Minor 4). Aceite: testes com relógio injetado e de que o dry-run não apaga nada.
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
- 2026-12-06 · M6-REV(M6a) · Decisão (regra de produto, pedido na revisão): no SaaS, enquanto o e-mail do dono da conta não for confirmado, a conta não cria chave de API nem cadastra/convida pessoa (`POST /api/admin/api-keys`, `/acessos`, `/whatsapp/team/members` respondem 403 `EMAIL_NOT_VERIFIED`); redefinir a senha de uma conta não verificada revoga as chaves `pls_` criadas antes. Não há convite pendente no sistema (a pessoa nasce com senha inicial), então só as chaves são revogadas. Fora do SaaS não vale (instalações antigas não têm o e-mail verificado) · Por quê: quem cadastra com e-mail alheio não consegue deixar porta dos fundos para depois · Custo se errado: baixo.
- 2026-12-06 · M6-T1 · Decisão (exceção à D5): as migrações `20261206T2000_contas_expand` e `20261206T2001_contas_contract` entram no mesmo release, sem uma versão intermediária entre a expand e o `NOT NULL` · Por quê: o SaaS ainda não está em produção, então não há container antigo gravando clínica sem conta durante o deploy; a contract repete o backfill por segurança e as migrações não mudam · Custo se errado: baixo (vale só até o primeiro deploy de produção; dali em diante a D5 volta a valer sem exceção).
- 2026-12-06 · M6-T7 · Decisão: no superadmin, só o papel `owner` muda conta (suspender, reativar, estender teste, trocar plano, overrides); `support` lê e abre acesso de suporte. Toda ação exige `reason` (≥ 3 caracteres) e grava a auditoria na mesma tx da mudança; leituras também são auditadas (`view.*`). Reativar volta para `trial` se o teste ainda vale e não há plano, senão `active`; estender teste (1 a 90 dias) só a partir de `trial`/`read_only`; trocar plano aceita qualquer id bem formado até a M7-T1 trazer a tabela de planos · Por quê: menor privilégio para a equipe de suporte e trilha completa para LGPD · Custo se errado: baixo.
- 2026-12-06 · M6-T9 · Decisão: a impersonação usa cookie próprio (`pulso_suporte`, 30 min, HttpOnly, SameSite=Strict) e uma sessão marcada com `impersonation_id`; a sessão real do superadmin fica intacta, abrir um novo acesso encerra os anteriores do mesmo admin, sair do painel encerra o acesso, e a sessão de suporte não troca senha nem derruba sessões (403 `SUPPORT_SESSION`). O acesso é `atendente` com `recepcao` só na clínica escolhida, ignorando `X-Clinic-Id` · Por quê: o superadmin nunca vê dado clínico (DUVIDAS Q17) e um vazamento do cookie de suporte expira sozinho · Custo se errado: baixo.
- 2026-12-06 · M6-T10 · Decisão: "Minha conta" é só do dono da conta (403 `ACCOUNT_FORBIDDEN` para os outros membros); o histórico do suporte mostra o nome do atendente, sem o e-mail · Por quê: assinatura e acessos de suporte são assunto de quem responde pela conta · Custo se errado: baixo.
- 2026-12-06 · M6-T9 (revisão M6b, Q17) · Decisão: a sessão de suporte é SOMENTE LEITURA com allowlist positiva própria, mais estreita que a da recepção: só GET de `/context`, `/appointments[/:id]`, `/patients[/:id]` (ficha redigida), `/studio`, `/studio/professionals`, `/studio/services`, `/clinic-services` e `/whatsapp/status`. Toda escrita responde 403 `SUPPORT_READ_ONLY`; o resto (conversas e mídia do WhatsApp, exames, anexos, prontuário, contratos, financeiro, IA) responde 403 `SUPPORT_FORBIDDEN`. A agenda do suporte sai também sem desfecho, encaminhamento, notas e sem os links/tokens do paciente (triagem, confirmação, ICS, mensagem de WhatsApp). Toda requisição do suporte, leitura inclusive, vai para o `audit_log` da clínica com `meta.suporte = {id, admin, motivo}` · Por quê: na sonda da revisão o suporte (com acesso de recepção) lia conversas de WhatsApp com dado de saúde e agia como a clínica sem trilha · Custo se errado: baixo (o suporte vê menos; amplia-se a allowlist se faltar algo).
- 2026-12-06 · revisão M6b · Decisão: `GET /api/public/triage/:token` não devolve mais a queixa principal (o formulário começa em branco) · Por quê: quem tem o link (quem agendou, não necessariamente o paciente) lia a queixa · Custo se errado: nenhum (o paciente redigita; o rascunho local continua).
- 2026-12-06 · M7-T1 · Decisão: `plans.id` = `code` (ids legíveis `essencial`, `profissional`, `agencia`; o código não muda depois de criado); coluna do ciclo é `billing_interval` (`interval` é palavra-chave no Postgres); `subscriptions` e `billing_events` (com `event_at` e `account_id`) já nascem na migração da T1; `accounts.plan_id` ganha FK para `plans` (id que não existia volta para nulo). Seed dos 3 planos da Q6 com preço 0 · Por quê: SQL sem aspas, FK protege a troca e o apagar de plano, a M7b não precisa de outra migração para as tabelas da spec · Custo se errado: baixo.
- 2026-12-06 · M7-T1 · Decisão: apagar plano só sem nenhum uso: com assinatura `active`/`overdue`/`pending` responde 409 `PLAN_HAS_ACTIVE_SUBSCRIPTION`; com conta no plano ou histórico de assinatura, 409 `PLAN_IN_USE`. O caminho é desativar (`active=false`). CRUD exige `reason` e audita (`plan.*`), leitura auditada (`view.plans`); só o `owner` da plataforma muda. Trocar o plano da conta aceita plano desativado (decisão do superadmin) · Custo se errado: baixo.
- 2026-12-06 · M7-T1 · Decisão: MRR = soma do preço mensal (anual ÷ 12) do plano das contas `active` e `overdue` (trial fora) · Custo se errado: nenhum (só painel).
- 2026-12-06 · M7-T2 · Decisão: conta sem plano no SaaS usa o plano padrão `PULSO_PLANO_PADRAO` (padrão `agencia`, o mais completo: o teste grátis mostra tudo); fora do SaaS conta sem plano não tem restrição. Somente leitura = `read_only`, `suspended`, `cancelled`, e também teste vencido e carência vencida antes do cron rodar. Suspensa lê e exporta (D13: a clínica nunca perde o prontuário) · Por quê: fail-closed sem depender do horário do cron · Custo se errado: baixo (trocar o plano padrão é env).
- 2026-12-06 · M7-T2 · Decisão: os direitos rodam dentro do `activeClinic` (depois do papel) em toda rota de `/api/admin` e na API v1 por chave; recurso fora do plano 403 `FEATURE_NOT_IN_PLAN`, escrita em somente leitura 423 `ACCOUNT_READ_ONLY`, erro ao ler 503 `ENTITLEMENTS_UNAVAILABLE` (leitura inclusive). Livres em somente leitura: `/api/admin/billing/*` (M7-T5) e `/api/auth` (outro router). Mapa em `server/billing/feature-map.mjs`; `/studio`, `/contracts/payers` e `GET /agency/clinics` ficam fora do mapa (agenda e lista de clínicas dependem deles) · Custo se errado: baixo.
- 2026-12-06 · M7-T3 · Decisão: limites somados na conta inteira (D11): clínicas fora as de exemplo, profissionais ativos (cadastrar e reativar contam; o clone conta os N copiados), pessoas distintas nas equipes (quem já é de outra clínica da conta não conta de novo), números de WhatsApp = clínicas com `wa_connections` (reconectar a mesma não conta), armazenamento = soma de `anexos.size_bytes` mais o envio (o resultado de exame é conferido contra a cota mas ainda não grava tamanho; fotos do site não contam). Estouro: 403 `LIMIT_REACHED`. Trava `account-limit` por (conta, limite) na tx da criação · Custo se errado: baixo.
- 2026-12-06 · M7-T4 · Decisão: cliente Asaas só com `fetch` e `User-Agent` próprio; valores em centavos na interface e reais no fio; `billingType` padrão `UNDEFINED`; erros viram `AsaasError` sem a chave nem o corpo do pedido; `listPayments` usa `GET /payments` com filtros e limite de 100 · Custo se errado: nenhum.
- 2026-12-06 · M2 · Decisão: trilhas A e B começaram em worktrees a partir de `b4a80ed` (antes da M2-T5..T8), em paralelo com o fim do M2, e recebem o `saas/m2` final por merge na fronteira de metade (A depois do M4, B depois do M7a) · Por quê: prazo de 06/12 · Custo se errado: conflitos de merge (pequenos, resolvidos pelo controlador).
- 2026-12-06 · M2-T5 · Decisão: releituras que gravam sem apagar usam `FOR NO KEY UPDATE` (`forNoKeyUpdate`); `FOR UPDATE` só onde a tx apaga a linha; travas consultivas (`lockResource`) antes das de linha, em ordem canônica · Por quê: `FOR UPDATE` no pai depois de INSERT de filha dá deadlock (reproduzido) · Custo se errado: baixo.
- 2026-12-06 · M2-T6 · Decisão: vazamentos cross-tenant achados pela suíte foram corrigidos (lançamento financeiro, Pix avulso e ações do Radar aceitavam ids de outra clínica; leituras de lançamentos sem `clinic_id`) · Por quê: objetivo da tarefa · Custo se errado: nenhum.
- 2026-12-06 · M2-T7 · Decisão: `schema-diff` compara o Postgres migrado com o retrato `scripts/schema-esperado.json`; toda migração nova exige `npm run schema:diff -- --gravar` no mesmo commit; `db-calls-report` removido · Por quê: sem SQLite não há mais lado para comparar · Custo se errado: baixo.
- 2026-12-06 · M2-REV · Decisão: o `/code-review high` do branch inteiro do M2 fica para o M11-REV (junto com M3–M10), porque cada tarefa do M2 passou por revisão própria (opus) com mutation checks · Por quê: prazo de 06/12 · Custo se errado: achado transversal aparece mais tarde.
- 2026-12-06 · revisão M6b (Minor 3), registrada na revisão M7a · Decisão (troca aceita): o `POST /api/auth/forgot` tem, além do limite por e-mail+IP, um teto global de 10 pedidos por hora por e-mail somando todos os IPs (`PULSO_FORGOT_MAX_POR_EMAIL`). Aceitamos que quem conhece o e-mail de alguém consiga esgotar esse teto e atrasar em até 1 h a redefinição de senha da vítima (a resposta continua igual e o login com a senha atual segue funcionando) · Por quê: sem o teto, um atacante com muitos IPs usa o Pulso para bombardear a caixa da vítima e queima a reputação do remetente SMTP; a redefinição atrasada é o mal menor e o suporte destrava pela CLI · Custo se errado: baixo (subir o teto pela variável).
- 2026-12-06 · revisão M7a · Decisão: o mapa rota → recurso normaliza o caminho (minúsculas, `//` colapsado, sem barra final) sem decodificar `%xx` (o Express também não decodifica para casar a rota); uma rota pode exigir vários recursos (API v1 de financeiro = `api` + `financeiro`) e nega no primeiro que falta; prontuário, exames e anexos fora do plano bloqueiam só a escrita (D13: a clínica nunca perde a leitura do prontuário); no SaaS, teste ou carência sem data válida contam como vencidos · Custo se errado: baixo.
- 2026-12-06 · revisão M7a · Decisão: o limite de clínicas conta `exemplo = 0` (não `is_demo`, que é a clínica padrão); "número de WhatsApp" = clínica com `config_enc` preenchido (o status por número vem com a M5-T6); criar clínica pela agência confere os direitos da conta de destino (503 se não der para ler); apagar o plano padrão (`PULSO_PLANO_PADRAO`) responde 409 `PLAN_IS_DEFAULT` e o boot confere que ele existe · Custo se errado: baixo.
- 2026-12-06 · M7-T5 · Decisão: o checkout reserva a assinatura `pending` numa tx (trava `billing-account`, segunda tentativa em 2 min responde 409 `CHECKOUT_IN_PROGRESS`), chama o Asaas fora da tx e grava os ids numa segunda tx. Primeiro vencimento = fim do teste se ainda vale, senão hoje (São Paulo). Plano novo vale no pagamento confirmado; troca de plano: ver a decisão da revisão M7b (I4) abaixo, que substitui a regra "vale na hora". Plano com preço 0 não se contrata (`PLAN_NOT_PURCHASABLE`); conta cancelada ou suspensa não contrata pelo painel · Custo se errado: baixo.
- 2026-12-06 · M7-T6 · Decisão: máquina de estados pura (`server/billing/estado.mjs`): pagamento confirmado ativa (exceto suspensa, que só o superadmin libera); cancelada é terminal (nova assinatura passa pelo suporte); `PAYMENT_OVERDUE` só rebaixa conta ativa e a carência (7 dias, `PULSO_CARENCIA_DIAS`) conta do processamento; estorno e chargeback suspendem; `SUBSCRIPTION_DELETED` só da assinatura atual cancela. Ordem pela data do evento (`accounts.billing_state_at`): evento mais velho que o último aplicado fica gravado com `error = 'sem efeito: …'`. Conta achada por assinatura, cliente ou `externalReference`; desconhecida grava com `error` e responde 200 (o Asaas não reenvia) · Custo se errado: baixo.
- 2026-12-06 · M7-T7 · Decisão: um job diário `billing.daily` às 08:00 (America/Sao_Paulo) roda as etapas em sequência, cada uma isolada; o livro de idempotência dos crons é a própria `billing_events` (`provider = 'pulso'`, `event_id = cron:…`), inclusive os avisos D-3/D-0; a reconciliação vira eventos sintéticos `reconc:<pagamento>:<status>` pela mesma máquina do webhook; cancelada há 90 dias (`PULSO_DIAS_ATE_PURGE`) enfileira `tenant.export` e `tenant.purge` com `dryRun: true` (o purge real é da M10). `registerBillingCrons(boss, deps)` fica exportado para a trilha A ligar no boot do pg-boss · Custo se errado: baixo.
- 2026-12-06 · M7-T8 · Decisão: site público fora do ar (503 `CLINIC_UNAVAILABLE`) só na página da clínica, nos horários e no agendar, quando a conta está em somente leitura ou o plano não tem `site`; links por token do paciente (confirmar, triagem, proposta, ICS) seguem no ar. No painel, somente leitura apaga e barra no clique os botões de gravar da área das páginas (`data-leitura` libera); quem barra de verdade é o servidor (423). Forçar status pelo superadmin (só `owner`, com motivo e auditoria) não toca no Asaas nem em `billing_state_at`. A sessão de suporte não lê `/billing/status` (fica sem faixa) · Custo se errado: baixo.
- 2026-12-06 · revisão M7b (I4) · Decisão (substitui "troca de plano de quem já pagou vale na hora" da M7-T5): só plano público (`public = 1`) se contrata pelo painel. Upgrade (preço maior) só vale no PAGO de uma fatura com o valor novo (ou maior); até lá a conta fica no plano atual e a assinatura guarda `pending_plan_id`. Downgrade (e desistir de um upgrade pendente) vale na hora · Por quê: subir e descer antes de pagar dava o plano maior pelo preço do menor · Custo se errado: baixo (quem sobe espera a próxima fatura ou paga a atual com o valor novo).
- 2026-12-06 · revisão M7b (I1/I2/I3) · Decisão: a conta guarda as cobranças em atraso (`overdue_payment_ids`); saindo de overdue/read_only, PAGO só reativa se não sobrar cobrança em atraso, e o pagamento de uma cobrança em atraso vale com qualquer data. RECEIVED de cobrança cujo CONFIRMED já foi processado não tem efeito. A reconciliação usa a data de agora para o pagamento de cobrança em atraso e não grava o evento descartado só pela ordem. A assinatura no Asaas leva `externalReference` = id da reserva (cliente = id da conta); o checkout busca antes de criar e depois de tempo esgotado ou falha de rede, e só desfaz a reserva em 4xx definitivo · Custo se errado: baixo.
- 2026-12-06 · revisão M7b (Minor 1/2/7) · Decisão: webhook sem token configurado responde o mesmo 401 do token errado (detalhe só no log); corpo autenticado sem id/tipo e falha de processamento respondem 200 e ficam em `billing_events` com `error` (a fila do Asaas não pausa; a reconciliação corrige). `GET /api/public/clinics` responde 404 no SaaS (`PULSO_SAAS=1`) e com `PULSO_ROOT_DOMAIN`: a lista de todas as clínicas não é pública · Custo se errado: baixo.
- 2026-12-06 · M8-T1 · Decisão: com `PULSO_ROOT_DOMAIN`, o host do pedido é classificado a cada pedido (sem cache) em app, raiz (`<raiz>` e `www.<raiz>`), clínica (`<slug>.<raiz>`, um rótulo só), domínio próprio (só `clinic_domains.status = 'active'`) ou desconhecido (404, API e página); `/api/health` passa por qualquer host (healthcheck do Coolify). `PULSO_PUBLIC_URL` tem de ser o host do app (o boot recusa outro) e o esquema e a porta dela valem para todas as origens. Slugs reservados (`app`, `admin`, `www`, `api`, `mail` e outros em `SUBDOMINIOS_RESERVADOS`) não viram subdomínio e o gerador de slug os pula · Por quê: o Host só serve para escolher o que servir, nunca para montar link · Custo se errado: baixo (cache entra se a medição pedir).
- 2026-12-06 · M8-T2 · Decisão: até 3 domínios por clínica; domínio é único no sistema (409 `DOMAIN_TAKEN` se de outra clínica); a raiz e seus subdomínios não se cadastram; o token TXT fica em `_pulso.<domínio>` e a consulta DNS roda fora da tx (a tx relê com `FOR NO KEY UPDATE` e só ativa se ainda pendente e com o mesmo token). Alvo do CNAME: `PULSO_DOMAIN_CNAME_TARGET`, senão `<slug>.<raiz>`. Cadastrar e verificar exigem o recurso `site` do plano · Custo se errado: baixo.
- 2026-12-06 · M8-T3 · Decisão: sem fila neste branch, o disparo do sync roda em segundo plano no próprio processo e só se `PULSO_TRAEFIK_DYNAMIC_DIR` existir; `registerDomainJobs(boss, deps)` fica exportado para a trilha A (fila `domains.sync`, cron `*/10 * * * *`, singletonKey). O YAML só tem o router HTTPS por domínio (o redirecionamento de HTTP e o desafio HTTP-01 são do Traefik do Coolify, validados na M9a-T4); o arquivo só é regravado quando muda · Custo se errado: baixo.
- 2026-12-06 · M8-T4 · Decisão: `publicOriginFor(db, clinic)` = domínio próprio ativo verificado primeiro, senão `<slug>.<raiz>`; sem a raiz, a origem de sempre. `origemPublica` virou `origemDoApp` (e-mails da conta, cobrança). Com a raiz, o site da clínica é a raiz do host dela (`/`), não `/c/<slug>`; a URL da TV segue `/tv/<slug>` no host da clínica · Custo se errado: baixo.
- 2026-12-06 · M8-T5 · Decisão: no app, `/` vai para `/admin` e `/c/<slug>`/`/agendar/<slug>` redirecionam (302) para o site da clínica; links antigos do paciente (confirmar, triagem, proposta, TV, `/api/public/clinic/<slug>`) seguem abrindo no app. No host da clínica só `/api/public` da própria clínica (slug ou id de outra dá 404) e as páginas do painel e do cadastro redirecionam para o app. Na raiz só `/api/public/site`. Redirecionamento só para origens da configuração ou de clínica existente, nunca para o Host. As rotas por token do paciente não são presas ao host (o token já identifica a clínica) · Custo se errado: baixo.
- 2026-12-06 · M8-T7 · Decisão: com a raiz, o CSRF compara a origem exata do host classificado (esquema e porta da `PULSO_PUBLIC_URL`), e não só o Host: os subdomínios das clínicas são same-site com o app e o cookie `SameSite=Strict` iria junto. `PULSO_CORS_ORIGIN` segue como origem extra. O cookie de sessão continua host-only (sem `Domain`) · Custo se errado: nenhum.
- 2026-12-06 · M8-T8 · Decisão: adiada (pendente). O boot recusa `PULSO_PLATFORM_HOST` até a tarefa entrar (fail-closed): sem o cookie próprio da plataforma e a passagem da impersonação para o app, o acesso de suporte quebraria. O superadmin segue em `/superadmin` no app; o portão já tem as regras do host da plataforma · Custo se errado: baixo (o Minor 7 da M6b segue aberto até a M8-T8).
- 2026-12-06 · revisão M8 (I-1) · Decisão: a chave de `clinic_domains` passa a ser (domain, clinic_id) e a unicidade vale só para o ativo (índice único parcial); pendente de outra clínica não bloqueia o cadastro. O primeiro a verificar vence (trava `clinic-domain` por domínio e reconferência na tx do verify; o perdedor fica com `DOMAIN_TAKEN`). Pendente expira em 7 dias contados de `pending_since` (housekeeping no `domains.sync`; verificar um vencido responde 404 `DOMAIN_EXPIRED`) · Por quê: o cadastro sem prova segurava o nome do dono real · Custo se errado: baixo.
- 2026-12-06 · revisão M8 (I-2) · Decisão: ativar exige o TXT e o desafio HTTP `http://<domínio>/.well-known/pulso/<token>`, servido pelo próprio app só para o Host do domínio cadastrado e respondido com um segredo por linha (`http_proof`, nunca exposto); a busca usa o `safeFetch` (endereço público, 5 s, redirect só no próprio domínio). O YAML ganha um router HTTP só do desafio para pendentes e ativos. `publicOriginFor` usa só domínio ativo com `routed_at` (marcado pelo `domains.sync` depois de gravar o YAML, no worker; a API só dispara o job). O cron reverifica os ativos e, na 3ª falha seguida, volta o domínio a pending (sai do HTTPS e dos links) · Custo se errado: baixo.
- 2026-12-06 · revisão M8 (I-3) · Decisão: `PAYMENT_DELETED`, `PAYMENT_REFUNDED` e `PAYMENT_RESTORED` tiram a cobrança de `overdue_payment_ids`; restaurada com `payment.status = OVERDUE` vale como um novo atraso. Se a lista esvazia, a conta presa só pelo atraso (overdue, ou read_only vinda da carência com `grace_until`) volta a ativa; estorno segue suspendendo. Superadmin forçando active ou reativando zera a lista. A reconciliação refaz a lista pelas cobranças OVERDUE listadas no Asaas (com a listagem completa; parcial só tira o id visto com outro status) e tira a conta de overdue quando a lista esvazia (de não vazia para vazia) · Custo se errado: baixo.
- 2026-12-06 · revisão M8 (I-4) · Decisão: o INSERT do `processarEvento` retoma a linha com `processed_at` nulo (o event_id só fica ocupado depois de processado). Erro transitório (SQLSTATE 40001, 40P01, 53300, 57014, 08xxx e afins, ou falha de conexão) responde 503 para o Asaas reenviar; erro de dados segue 200 registrado. O `billing.daily` reprocessa as linhas com erro e `processed_at` nulo até 5 tentativas (`billing_events.attempts`), e a reconciliação consulta `GET /subscriptions/:id` (deleted ou 404 = `SUBSCRIPTION_DELETED` sintético). `registrarErro` não sobrescreve o `error` de evento já processado (Minor 10) · Custo se errado: baixo.
- 2026-12-06 · revisão M8 (menores) · Decisão: slug reservado recusado no estúdio (400 `SLUG_RESERVED`); boot recusa qualquer `PULSO_PLATFORM_HOST` não vazio; `app.<raiz>/c/<slug>` redireciona só para `<slug>.<raiz>`; sync do Traefik serializado pela trava `domains-sync` (lê o banco depois dela), sync no boot do worker e remoção de clínica dispara o sync; na adoção do checkout, 4xx ao atualizar o valor não desfaz a reserva (fica `conferir` e a próxima tentativa resolve), `RESERVA_MS` = 5 min; forçar cancelled de novo tenta outra vez e cancela todas as assinaturas vivas da conta no Asaas; o pagamento não reverte o plano sob medida (só promove o upgrade pendente ou dá plano à conta sem plano) e a troca compara o preço com o plano da conta; uma troca de plano por vez (`subscriptions.change_reserved_at`); cookies de sessão e de suporte com prefixo `__Host-` em HTTPS (nome antigo lido por uma versão) e `parseCookies` fica com o primeiro valor · Custo se errado: baixo.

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

