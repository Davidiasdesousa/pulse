# Plano M2: Postgres, migrações e isolamento

> Execução: subagent-driven-development, uma tarefa por vez, com revisão a cada tarefa. Fichas, interfaces e critérios de aceite estão no [BACKLOG](../../saas/BACKLOG.md#m2-postgres-migrações-e-isolamento). Este plano só fixa a ordem, o ambiente e os ajustes decididos ao abrir o marco.

**Branch:** `saas/m2` (a partir de `saas/m1`). PR para `saas/m1` (empilhado), como no M1.

## Ambiente de dev

- Postgres 17 em container: `docker compose -f docker-compose.dev.yml up -d`. Porta do host **5434** (na máquina de dev a 5432 é de um Postgres 18 local e a 5433 de outro projeto); `PULSO_PG_PORT` sobrescreve.
- `DATABASE_URL=postgres://pulso:pulso@127.0.0.1:5434/pulso` e `PULSO_TEST_DATABASE_URL=postgres://pulso:pulso@127.0.0.1:5434/postgres` (os testes criam e apagam um banco por execução a partir dela).
- Sem `PULSO_TEST_DATABASE_URL`, os testes que precisam de Postgres são pulados com aviso visível até a M2-T4; da M2-T4 em diante, `npm test` exige Postgres (CI com service `postgres:17`).

## Ordem

| # | Tarefa | Modelo do implementador | Revisão |
|---|---|---|---|
| 1 | M2-T1 adaptador `createPgDb` + testes compartilhados | opus | opus (semântica de tx) |
| 2 | M2-T2 migrações + baseline + schema-diff | sonnet | sonnet |
| 3 | M2-T3 dialeto (+ pendências de portabilidade da M1-T6, ver ajustes) | sonnet | opus |
| 4 | M2-T4 app no Postgres, testes contra Postgres | opus | opus |
| 5 | M2-T5 travas por recurso ‖ M2-T6 isolamento cross-tenant | sonnet ‖ sonnet | opus ‖ sonnet |
| 6 | M2-T7 remover SQLite do banco principal | sonnet | sonnet |
| 7 | M2-T8 medição local | sonnet | leitura do controlador |
| 8 | M2-REV `/code-review high` do branch | - | opus |

## Ajustes decididos ao abrir o marco

1. As pendências de portabilidade herdadas da M1-T6 que estavam na ficha da M2-T1 (contagens com try/catch no `DELETE /patients/:id`, `audit` dentro da tx de `ligarProfissional`, releitura do `handleUpdateWebhook`, padrão de `handleUpdateStudioClinic`) vão para a **M2-T3**: são código de rota, e a M2-T1 fica só no adaptador. A troca de senha com scrypt fora da tx (`fila.mjs`) e a falha em SQL de savepoint marcando o topo ficam na M2-T1.
2. Cada execução de teste contra Postgres usa um banco próprio (`pulso_test_<rand>`), criado e apagado pelo próprio teste ou pelo `run-tests`.
