# Pulso SaaS: M0 (fundação) e M1 (camada de dados assíncrona). Plano de implementação

> **Para agentes:** SUB-SKILL OBRIGATÓRIA: use superpowers:subagent-driven-development (recomendado) ou superpowers:executing-plans para executar tarefa a tarefa. Os passos usam checkbox (`- [ ]`). O estado oficial de cada tarefa fica em [docs/saas/BACKLOG.md](../../saas/BACKLOG.md); atualize lá ao concluir.

**Objetivo:** deixar todo o acesso ao banco principal assíncrono, através da interface `Db`, ainda sobre o SQLite e sem mudar comportamento, para que o M2 troque o driver por Postgres sem tocar nas rotas.

**Arquitetura:** `server/data/db.mjs` expõe `wrapSqlite(raw)`, que implementa `Db` (`one/all/run/script/tx/close`). Durante o M1 ele também repassa `prepare/exec` síncronos, para que os módulos ainda não convertidos continuem funcionando. A conversão vai do núcleo (helpers compartilhados, em série) para as folhas (arquivos de rota, em paralelo), e termina removendo o repasse.

**Stack:** Node 22.13+ (o ambiente local roda 24.16), Express 5 (já repassa rejeições de handlers async ao tratador de erro), `node:sqlite`, `node:test`.

**Spec:** [docs/superpowers/specs/2026-12-05-pulso-saas-design.md](../specs/2026-12-05-pulso-saas-design.md) (D2, D3, D20 e §4.1).

## Restrições globais

- Não alterar **nenhum texto de SQL** no M1, só a forma da chamada. Dialeto é assunto do M2.
- Não alterar formato de resposta, códigos HTTP nem regras de negócio. Não otimizar N+1.
- `server/datasus.mjs` usa o banco **`sus.sqlite`** (D6) e fica **fora** da conversão. Só as funções que recebem o banco principal mudam (ex.: `countClinicSusAlerts`, em `sus-clinica.mjs`).
- As funções `ensure*Schema`, `ensure*Table(s)` e `ensureColumn` continuam síncronas no M1 (o M2 troca todas por migrações). Na M1-T9 elas passam a receber `db.raw` explicitamente.
- Mensagens de commit em português, no padrão `tipo(escopo): descrição`. **Nunca** adicionar `Co-Authored-By` nem assinatura do Claude (preferência do usuário).
- Linha de base dos testes em 05/12/2026: **42 passam e 5 falham** (ver M0-T1). Até a M0-T1 terminar, o portão é "nenhuma falha nova". Depois dela, "tudo verde".
- Marca visível: **Bio Leitura** (spec D21). Identificadores internos (`PULSO_*`, nome do pacote, cookies, prefixo `pls_`) não mudam.
- Ambiente: Windows 11. O Bash é Git Bash, e os comandos dos portões usam sintaxe POSIX. Node local 24.16; o CI usa 22.x.

## Foco de revisão

1. **Agendamento duplo sob concorrência.** 20 `POST /api/public/clinic/:slug/book` simultâneos no mesmo horário: exatamente 1 resposta 201 e 19 respostas 409. Teste na M1-T5.
2. **`await` esquecido.** Uma função que agora devolve Promise e é usada como valor (`if (getMembershipRole(...))` é sempre verdadeiro) vira **falha de segurança**. Portão de grep em toda tarefa, e teste de acesso negado na M1-T4.
3. **Transação SQLite intercalada.** Com `tx` aberta, uma consulta de outra requisição não pode entrar na transação nem ser desfeita pelo rollback. Teste na M1-T1.
4. **Dois pagamentos simultâneos** em `POST /api/admin/fila/:id/pagamento` geram uma única transação financeira. Teste na M1-T6.G4.
5. **Dois `/api/auth/setup` simultâneos** numa instalação vazia criam um único dono. Teste na M1-T4.

---

## M0: Fundação

### Tarefa M0-T1: triar as 5 falhas da linha de base

**Arquivos:**
- Modificar: `scripts/run-tests.mjs` (testes DATASUS e "Demo por função")
- Possivelmente: `server/*.mjs`, se o 404 for bug real

**Interfaces:**
- Produz: `npm test` com 0 falhas. Testes que dependem da base DATASUS indexada aparecem como `[SKIP] <nome>: base DATASUS ausente` quando `data/datasus/` não tem pacotes, e o resumo passa a mostrar `N passou, M pulou, 0 falhou`.

- [ ] **Passo 1:** rodar `npm test` e confirmar as 5 falhas: `DATASUS: base sus.sqlite indexada...`, `DATASUS Diff...`, `DATASUS Validador Anti-Glosa...`, `Demo por função...` (404 em `run-tests.mjs:312`) e `Radar SUS da clínica...` (`Provided value cannot be bound to SQLite parameter 1`).
- [ ] **Passo 2:** investigar o 404 de "Demo por função" com superpowers:systematic-debugging. Ler `run-tests.mjs:258-320` e identificar a rota que responde 404. Se for bug do servidor, escrever o conserto com teste. Se depender de ambiente (data ou `PULSO_DEMO`), deixar o teste determinístico.
- [ ] **Passo 3:** confirmar que "Radar SUS da clínica" falha por falta da base (o parâmetro `undefined` vem da busca SIGTAP vazia). Se não for isso, tratar como bug.
- [ ] **Passo 4:** criar `skip(name, reason)` no runner e uma guarda `const susPronto = listLocalPackages().length > 0 && getSusStatus()...`. Os 4 testes DATASUS e o Radar SUS usam `susPronto ? test(...) : skip(...)`.
- [ ] **Passo 5:** rodar `npm test`. Esperado: `0 falhou`, com os testes DATASUS como `pulou` nesta máquina.
- [ ] **Passo 6:** commit `test: pular testes DATASUS sem base indexada e corrigir demo por funcao`.

### Tarefa M0-T2: runner de testes unitários e CI

**Arquivos:**
- Criar: `test/smoke.test.mjs`, `.github/workflows/ci.yml`
- Modificar: `package.json` (scripts)

**Interfaces:**
- Produz: `npm run test:unit` = `node --test test/`, `npm run test:e2e` = `node scripts/run-tests.mjs` e `npm test` = `npm run test:unit && npm run test:e2e`. Todo teste unitário novo do projeto fica em `test/**/*.test.mjs` e usa `node:test` com `node:assert/strict`.

- [ ] **Passo 1:** `test/smoke.test.mjs` com um teste `"createApp sobe e /api/health responde ok"`: chama `createApp({ dbPath: <tmp>, silent: true, whatsappDir: <tmp> })`, faz `app.listen(0)` e `fetch('/api/health')`, e verifica `status === 200` e `body.ok === true`.
- [ ] **Passo 2:** ajustar os scripts do `package.json` e rodar `npm run test:unit`. Esperado: `pass 1`.
- [ ] **Passo 3:** `.github/workflows/ci.yml`, disparado em `push` e `pull_request`. Usa Node 22.x, `npm ci`, `npm run typecheck` e `npm test`. Postgres ainda não, porque entra na M2-T1.
- [ ] **Passo 4:** commit `ci: adicionar testes unitarios com node:test e workflow de CI`.

### Tarefa M0-T3: relatório de progresso da conversão

**Arquivos:**
- Criar: `scripts/db-calls-report.mjs` e `scripts/db-calls-allowlist.json`

**Interfaces:**
- Produz: `node scripts/db-calls-report.mjs [--file server/x.mjs] [--check]`. Imprime, por arquivo de `server/` (exceto `server/data/`), quantas chamadas `\bdb\.(prepare|exec)\(` ainda restam e o total. Com `--check`, sai com código 1 se algum arquivo passar do número permitido na allowlist (`{ "server/datasus.mjs": { "max": 999, "motivo": "sus.sqlite (D6)" } }`). Arquivos fora da allowlist têm `max` 0.

- [ ] **Passo 1:** `test/db-calls-report.test.mjs` com o teste `"conta chamadas legadas por arquivo"`. Usa um diretório temporário com `a.mjs` contendo duas chamadas `db.prepare(` e uma `db.exec(`, e verifica que o relatório devolve `{ "a.mjs": 3 }` pela função exportada `countLegacyCalls(dir): Record<string, number>`.
- [ ] **Passo 2:** implementar e rodar o teste. Esperado: PASS.
- [ ] **Passo 3:** rodar `node scripts/db-calls-report.mjs`. Resultado real (05/12): total 794 (720 no banco principal + 74 no datasus, que está na allowlist).
- [ ] **Passo 4:** commit `chore: relatorio de chamadas sincronas ao banco`.

### Tarefa M0-T4: marca Bio Leitura (spec D21)

**Arquivos:**
- Copiar: `C:/Users/DaviD/Documents/Projetos/bio_leitura/public/logo.png` → `public/brand/logo.png` e `C:/Users/DaviD/Documents/Projetos/bio_leitura/src/app/favicon.ico` → `public/favicon.ico`
- Modificar: `index.html` (`<title>`, ícones), `src/components/PulsoLogo.tsx` (passa a renderizar `/brand/logo.png` com o texto "Bio Leitura"; o nome do componente pode continuar), os textos visíveis com "Pulso" nos 29 arquivos de `src/`, `public/privacidade.html`, `public/termos-de-uso.html` e as strings de `server/` que chegam ao usuário ou ao paciente (mensagens de WhatsApp, ICS, título da TV, e-mails e textos de erro exibidos)
- Remover: `public/pulsinho.png`, `public/favicon-64.png`, `public/favicon.svg` e as referências a eles (o Pulsinho sai da UI)
- Teste: `test/brand.test.mjs`

**Interfaces:**
- Produz: o nome visível do produto é exatamente `Bio Leitura`. Os identificadores internos **não mudam**: variáveis `PULSO_*`, `name` do `package.json`, nomes de arquivo de banco, nomes de cookie, prefixo `pls_` das chaves de API, classes CSS e nomes de componentes ou funções.

- [ ] **Passo 1:** escrever `test/brand.test.mjs`:
  - `"index.html usa a marca Bio Leitura"`: lê `index.html`, que contém `<title>` com `Bio Leitura`, `href="/favicon.ico"`, e não contém `Pulso`
  - `"páginas públicas sem a marca antiga"`: `public/privacidade.html` e `public/termos-de-uso.html` não contêm `/\bPulso\b/`
  - `"logo e ícone existem"`: `fs.existsSync("public/brand/logo.png")` e `fs.existsSync("public/favicon.ico")`
- [ ] **Passo 2:** `npm run test:unit`. Esperado: FAIL nos três.
- [ ] **Passo 3:** copiar os arquivos, trocar os textos visíveis e remover o Pulsinho. Para cada `Pulso` que **ficar** em `src/` ou `server/`, ele precisa ser identificador interno. Listar os que ficaram no relatório: `grep -rn "Pulso" src server index.html public --include=*.tsx --include=*.ts --include=*.mjs --include=*.html --include=*.css`.
- [ ] **Passo 4:** `npm run typecheck`, `npm test` (0 falhou) e `npm run build`.
- [ ] **Passo 5:** verificação visual: `npm start` + `npm run dev`, abrir `/admin?demo` e a landing, conferir logo e título e anotar no relatório.
- [ ] **Passo 6:** commit `feat(marca): Bio Leitura no lugar de Pulso na interface e nos textos ao paciente`.

---

## M1: camada de dados assíncrona sobre o SQLite

### Receita de conversão (vale para as tarefas M1-T3 a M1-T8)

| Antes | Depois |
|---|---|
| `db.prepare(SQL).get(a, b)` | `await db.one(SQL, [a, b])` |
| `db.prepare(SQL).all(a)` | `await db.all(SQL, [a])` |
| `db.prepare(SQL).run(a)` | `await db.run(SQL, [a])` (`.changes` continua igual) |
| `db.exec(SQL)` (DDL ou vários comandos) | `await db.script(SQL)` |
| `const st = db.prepare(SQL); for (...) st.run(x)` | `for (...) await db.run(SQL, [x])`, dentro de `db.tx` se o laço tem mais de 20 iterações ou precisava ser atômico |
| `db.exec("BEGIN") ... COMMIT/ROLLBACK` | `await db.tx(async (tx) => { ... })`, usando `tx` (não `db`) dentro dele |

Regras:
1. Uma função que passa a ter `await` vira `async`, e **todo** chamador recebe `await`, subindo até o handler. O Express 5 aceita handlers e middlewares async.
2. Proibido `forEach(async`. Para `map`, use `await Promise.all(arr.map(async …))` só quando a ordem não importa. O padrão é `for…of`.
3. Callbacks de `filter/sort/some/find` que consultam o banco: buscar os dados antes ou trocar por `for…of`.
4. Leitura seguida de escrita que depende dela (D20) vai dentro de `db.tx`.
5. Não mexer no texto do SQL, no formato de resposta nem na lógica.

Portões de cada arquivo convertido (rodar todos):
```bash
node scripts/db-calls-report.mjs --file server/<arquivo>.mjs        # esperado: 0 (ou o máximo da allowlist)
grep -nE "forEach\(async" server/<arquivo>.mjs                       # esperado: nada
grep -nE "[^t] db\.(one|all|run|script|tx)\(" server/<arquivo>.mjs | grep -v "await\|return db\.\|Promise\.all"   # esperado: nada
node --check server/<arquivo>.mjs
npm test                                                              # esperado: 0 falhou
```

### Tarefa M1-T1: adaptador `wrapSqlite`

**Arquivos:**
- Criar: `server/data/db.mjs` e `test/data-db.test.mjs`

**Interfaces:**
- Produz: `wrapSqlite(raw: DatabaseSync): Db & { raw: DatabaseSync, prepare: Function, exec: Function }`, com o typedef `Db` da spec §4.1 e `dialect: 'sqlite'`. `prepare`/`exec` são o repasse legado temporário (some na M1-T9). Uma `tx` aninhada lança `Error("tx aninhada nao suportada")` (substituído na M1-T1b: savepoint).

- [ ] **Passo 1:** escrever `test/data-db.test.mjs` com um banco `:memory:` e `CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)`:
  - `"one devolve undefined sem linha"`: `assert.equal(await db.one("SELECT * FROM t WHERE id = ?", [1]), undefined)`
  - `"all devolve array vazio"`: `assert.deepEqual(await db.all("SELECT * FROM t"), [])`
  - `"run devolve changes"`: `assert.equal((await db.run("INSERT INTO t (v) VALUES (?)", ["a"])).changes, 1)`
  - `"tx confirma"`: depois de `tx` com 2 inserts, `COUNT(*) === 2`
  - `"tx desfaz ao lançar"`: `tx` com insert e depois `throw new Error("x")`; o `await` rejeita com `"x"` e `COUNT(*) === 0`
  - `"consulta de fora espera a tx"`: abrir `tx` que insere `"dentro"`, espera 50 ms e lança erro. Ao mesmo tempo, `db.run(INSERT "fora")`. Depois de tudo, as linhas são exatamente `["fora"]` (a de fora não foi desfeita)
  - `"tx aninhada lança"`: `db.tx(tx => tx.tx(...))` rejeita com `/aninhada/` (substituído na M1-T1b: savepoint)
  - `"repasse legado funciona"`: `db.prepare("SELECT 1 AS x").get().x === 1`
- [ ] **Passo 2:** `npm run test:unit`. Esperado: FAIL, porque o módulo não existe.
- [ ] **Passo 3:** implementar. A trava é uma fila de Promises: `one/all/run/script` fora de tx esperam `txLock`, e o handle `tx` passado ao callback não espera.
- [ ] **Passo 4:** `npm run test:unit`. Esperado: PASS.
- [ ] **Passo 5:** commit `feat(data): adaptador Db assincrono sobre node:sqlite`.

### Tarefa M1-T2: ligar o adaptador no `createApp`

**Arquivos:**
- Modificar: `server/index.mjs` (`createApp`, `db` da linha 50), `server/db.mjs` (`getDb` devolve o embrulhado)

**Interfaces:**
- Consome: `wrapSqlite` (M1-T1).
- Produz: todos os routers recebem um `Db` embrulhado. `createApp` continua devolvendo `{ app, db, wa, ... }`, agora com `db` embrulhado.

- [ ] **Passo 1:** em `createApp`, `const db = providedDb || wrapSqlite(dbPath ? openDatabase(dbPath) : getDb())`. Se `providedDb` vier cru (`!providedDb.one`), embrulhar também.
- [ ] **Passo 2:** `npm test`. Esperado: 0 falhou, porque o repasse mantém tudo funcionando.
- [ ] **Passo 3:** commit `refactor(data): routers recebem Db embrulhado`.

### Tarefa M1-T3: núcleo 1 (helpers pequenos compartilhados)

**Arquivos:**
- Modificar: `server/db.mjs` (`backfillClinicMembers`), `server/security.mjs` (`audit` e as leituras/escritas de `pulso_config`, exceto o `CREATE TABLE`), `server/webhooks.mjs` (`dispatchWebhookEvent`, `deliverWebhook`), `server/ia-custos.mjs` (`registrarUso`, `gastoDoMesCents`, `resumoGastosIa`), `server/problemas.mjs` (`touchProblemFromNote`), `server/fila.mjs` (só `tvChaveDe`)
- Modificar os chamadores em qualquer arquivo: só acrescentar `await` e `async`

**Interfaces:**
- Produz (todos passam a devolver Promise): `backfillClinicMembers(db): Promise<number>`, `audit(db, req, action, opts): Promise<void>`, `origemPublica(...)`, `dispatchWebhookEvent(db, clinicId, event, payload): Promise<any[]>`, `registrarUso(db, opts): Promise<void>`, `gastoDoMesCents(db, clinicId, dolar?): Promise<number>`, `resumoGastosIa(...)`, `touchProblemFromNote(db, opts): Promise<void>`, `tvChaveDe(db, clinicId): Promise<string>`.

- [ ] **Passo 1:** `grep -rn "audit(\|dispatchWebhookEvent(\|registrarUso(\|gastoDoMesCents(\|resumoGastosIa(\|touchProblemFromNote(\|tvChaveDe(\|backfillClinicMembers(\|origemPublica(" server scripts` para listar os chamadores.
- [ ] **Passo 2:** converter seguindo a receita. Onde `audit` era chamado sem esperar resultado (fire-and-forget), usar `await` mesmo assim, para não perder erro.
- [ ] **Passo 3:** rodar os portões da receita nos 6 arquivos.
- [ ] **Passo 4:** commit `refactor(data): helpers compartilhados assincronos (audit, webhooks, ia-custos, problemas)`.

### Tarefa M1-T4: núcleo 2 (`auth.mjs`)

**Arquivos:**
- Modificar: `server/auth.mjs` (todas as 47 chamadas), os chamadores de `getMembershipRole`, `addClinicMember`, `listClinicsForUser`, `resolveClinicForUser`, `getMembership`, `createSession`, `getSessionUser`, `authenticateApiKey`, `hardenInstallation` e dos middlewares
- Teste: `test/auth-async.test.mjs`

**Interfaces:**
- Produz: todas essas funções async, com os mesmos nomes e parâmetros. `createActiveClinicMiddleware(db)`, `createRequireAuth(db)` e `createRequireApiKey(db, scope)` devolvem middlewares async. `/api/auth/setup` roda dentro de `db.tx` (contagem de usuários + inserção).

- [ ] **Passo 1:** escrever `test/auth-async.test.mjs`:
  - `"membro de A não acessa B"`: duas clínicas, o usuário só é membro de A. `GET /api/admin/context` com `X-Clinic-Id: <B>` responde **403**
  - `"setup simultâneo cria um só dono"`: banco vazio, 10 `POST /api/auth/setup` em paralelo com o token certo. Exatamente 1 resposta 201, as outras 409, e `COUNT(*) FROM users = 1`
- [ ] **Passo 2:** rodar. Esperado: o primeiro passa (comportamento atual) e o segundo pode passar ou falhar. Registrar o resultado.
- [ ] **Passo 3:** converter `auth.mjs` seguindo a receita e colocar o `/setup` em `db.tx`.
- [ ] **Passo 4:** portões da receita, mais `grep -rnE "if \(!?(getMembershipRole|getMembership|resolveClinicForUser|getSessionUser|authenticateApiKey)\(" server`. Esperado: nada; sempre com `await`.
- [ ] **Passo 5:** `npm test`. Esperado: 0 falhou, e os dois testes novos PASS.
- [ ] **Passo 6:** commit `refactor(auth): sessao, membros e middlewares assincronos; setup atomico`.

### Tarefa M1-T5: núcleo 3 (helpers exportados das rotas e trava do agendamento)

**Arquivos:**
- Modificar: `server/routes-public.mjs` (`isProfessionalSlotFree`, `computeAvailableSlots`, se consultam o banco, e os trechos de reserva nas linhas ~636 e ~1057), `server/routes-growth.mjs` (`recordRecoveryAction`, `buildRecoveryReport`, `buildFinanceSummary`, `ensureUniqueSlug` e o trecho da linha ~3154), mais os chamadores
- Teste: `test/booking-race.test.mjs`

**Interfaces:**
- Produz: `isProfessionalSlotFree(db, clinic, prof, startsAt, durationMin, opts?): Promise<{ok: boolean, reason?: string}>` (mantém o formato de retorno atual), `computeAvailableSlots(...)`: Promise, `recordRecoveryAction(db, clinic, body): Promise<...>`, `buildRecoveryReport(...)`: Promise, `buildFinanceSummary(db, clinic, filters): Promise<...>`, `ensureUniqueSlug(db, desired, excludeId?): Promise<string>`. As três reservas (agendamento público, reagendamento e criação pela API v1) fazem a checagem e a escrita **dentro do mesmo `db.tx`**.

- [ ] **Passo 1:** escrever `test/booking-race.test.mjs` com `"20 reservas simultâneas no mesmo horário: 1 aceita, 19 recusadas"`. Usa a clínica do seed, pega o primeiro slot livre de `GET /api/public/clinic/:slug/slots` e dispara 20 `POST /book` em paralelo (telefones diferentes). Verifica `201 === 1`, `409 === 19` e uma única consulta nesse horário no banco.
- [ ] **Passo 2:** converter seguindo a receita e pôr as três reservas em `db.tx`.
- [ ] **Passo 3:** portões e `npm test`. Esperado: 0 falhou, e a corrida PASS.
- [ ] **Passo 4:** commit `refactor(agenda): checagem de horario assincrona e reserva atomica`.

### Tarefa M1-T6: conversão das folhas (6 grupos em paralelo)

Cada grupo é uma subtarefa independente (M1-T6.G1 a G6), executada numa **worktree própria** (`superpowers:using-git-worktrees`) a partir do branch `saas/m1` já com a M1-T5. Cada grupo só edita os arquivos que são seus. Se precisar mudar arquivo de outro grupo, **para e registra** no BACKLOG em vez de editar. A integração é sequencial: merge de G1, `npm test`, merge de G2, e assim por diante.

| Grupo | Arquivos que são seus | Chamadas | Atenção |
|---|---|---|---|
| G1 | `server/routes-admin.mjs`, `server/sus-clinica.mjs` (`countClinicSusAlerts` recebe o banco principal async e o sus.sqlite continua síncrono) | 104 | linha 1189 mistura os dois bancos |
| G2 | `server/routes-growth.mjs` (o que sobrou depois da M1-T5) | ~125 | Modo Agência (`/agency/clinics/clone`, laço grande, usar `db.tx`), API v1 |
| G3 | `server/routes-public.mjs` (o que sobrou), `server/demo-day.mjs`, `server/seed.mjs`, `server/index.mjs` (só a chamada do seed e o boot) | ~80 | `seedDatabase` vira async, então `createApp` vira async (os testes já usam `await createApp`) e o boot no fim de `index.mjs` usa `await`. Confirmação, triagem e proposta por token |
| G4 | `server/fila.mjs` (o que sobrou), `server/problemas.mjs` (router), `server/midia.mjs` | ~115 | **pagamento** (`POST /fila/:id/pagamento`, linha ~600) em `db.tx`, com teste `"dois pagamentos simultâneos geram uma transação"` em `test/fila-pagamento.test.mjs` |
| G5 | `server/routes-gestao.mjs`, `server/primeiro-acesso.mjs` | 67 | `BEGIN/COMMIT` da linha ~699 vira `db.tx`. `createInstallments(db, …)` recebe `tx` |
| G6 | `server/whatsapp.mjs`, `server/atendimento.mjs`, `server/routes-whatsapp.mjs`, `server/ai.mjs` | ~140 | O caminho do Baileys continua funcionando (ele sai no M5). Os Maps em memória ficam (eles saem no M3) |

Passos de **cada** grupo:
- [ ] **Passo 1:** `node scripts/db-calls-report.mjs --file <cada arquivo>` e anotar o número inicial.
- [ ] **Passo 2:** converter seguindo a receita.
- [ ] **Passo 3:** portões da receita nos arquivos do grupo. Os `ensure*` ficam (allowlist temporária com motivo `"ensure* ate M1-T9"`).
- [ ] **Passo 4:** `npm test`. Esperado: 0 falhou.
- [ ] **Passo 5:** commit `refactor(data): <grupo> assincrono` e atualizar o BACKLOG.

### Tarefa M1-T7: testes e scripts no novo formato

**Arquivos:**
- Modificar: `scripts/run-tests.mjs` (123 chamadas diretas), `scripts/usuario.mjs`, `scripts/popular-3-meses.mjs`

**Interfaces:**
- Consome: `Db`. Os scripts abrem o banco com `wrapSqlite(openDatabase(path))`.

- [ ] **Passo 1:** converter seguindo a receita. Nos testes, `db.prepare(SQL).get(x)` vira `await db.one(SQL, [x])`.
- [ ] **Passo 2:** `node scripts/db-calls-report.mjs` já não conta `scripts/`. Conferir com `grep -c "db\.prepare\|db\.exec" scripts/*.mjs`. Esperado: 0.
- [ ] **Passo 3:** `npm test`, `node scripts/usuario.mjs --help` e `node scripts/popular-3-meses.mjs` num banco temporário. Esperado: sem erro.
- [ ] **Passo 4:** commit `test: testes e scripts usam a interface Db`.

### Tarefa M1-T8: estado em memória mapeado (preparação do M3)

**Arquivos:**
- Criar: `docs/saas/estado-em-memoria.md`

- [ ] **Passo 1:** documentar cada `new Map()`/`setTimeout` com estado entre requisições (`auth.mjs:42`, `ai.mjs:248-249`, `ai.mjs:843`, `atendimento.mjs:88`, `whatsapp.mjs:136`): o que guarda, quem lê e escreve, e a tarefa do M3 ou M5 que o remove. Conferir com `grep -n "new Map()" server/*.mjs` que não faltou nenhum.
- [ ] **Passo 2:** commit `docs(saas): mapa do estado em memoria`.

### Tarefa M1-T9: remover o repasse legado

**Arquivos:**
- Modificar: `server/data/db.mjs` (tirar `prepare`/`exec` do objeto e manter `raw`), todos os `ensure*` (recebem `db.raw` e são chamados como `ensureX(db.raw)`), `scripts/db-calls-allowlist.json` (só `server/datasus.mjs` e as funções `ensure*`, com motivo `"substituido por migracoes no M2"`)

- [ ] **Passo 1:** no `test/data-db.test.mjs`, trocar `"repasse legado funciona"` por `"repasse legado removido"`: `assert.equal(db.prepare, undefined)`.
- [ ] **Passo 2:** remover o repasse e rodar `npm test`. Corrigir cada `db.prepare is not a function` que aparecer (é um ponto que escapou da conversão).
- [ ] **Passo 3:** `node scripts/db-calls-report.mjs --check`. Esperado: código de saída 0.
- [ ] **Passo 4:** commit `refactor(data): remover repasse sincrono legado`.

### Tarefa M1-T10: revisão do marco M1

- [ ] **Passo 1:** `npm test` (0 falhou), `npm run typecheck`, `node scripts/db-calls-report.mjs --check`.
- [ ] **Passo 2:** subir `npm start` e `npm run dev` e testar à mão: login, agenda, agendamento público, fila com pagamento, conversa e Radar SUS. Anotar no BACKLOG.
- [ ] **Passo 3:** revisão do branch inteiro com `/code-review high` sobre `main...saas/m1`. Corrigir os achados confirmados.
- [ ] **Passo 4:** abrir o PR `saas/m1` → `main` (sem assinatura do Claude) e marcar o M1 como concluído no BACKLOG.
