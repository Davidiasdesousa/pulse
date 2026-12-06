# Plano M3–M8 (trilhas A e B em paralelo)

> Execução: subagent-driven-development. **Por causa do prazo de 06/12/2026, cada marco é dividido em duas metades (a/b), cada metade com um implementador que faz várias tarefas em sequência (TDD, commit por tarefa) e uma revisão por metade.** Fichas, interfaces e aceites estão no [BACKLOG](../../saas/BACKLOG.md). Infra (M9a/M9b) continua por último, depois do M10 (decisão do Davi).

## Pré-requisito
M2 concluído (app só em Postgres). Postgres de dev: container `pulso-pg-dev`, porta 5434. `PULSO_TEST_DATABASE_URL=postgres://pulso:pulso@127.0.0.1:5434/postgres`.

## Worktrees e branches
| Trilha | Worktree | Branch | Marcos |
|---|---|---|---|
| A | `../pulse-wt/a` | `saas/m3`, depois `saas/m4`, `saas/m5` (cada um a partir do anterior) | M3 → M4 → M5 |
| B | `../pulse-wt/b` | `saas/m6`, depois `saas/m7`, `saas/m8` | M6 → M7 → M8 |

`node_modules` por junção (PowerShell `New-Item -ItemType Junction`), removida com `cmd /c rmdir` antes de `git worktree remove`. Dependência nova numa trilha: `npm install <pkg>` dentro da worktree **sem** junção (a junção aponta para o `node_modules` do repo principal: instale lá também, ou desfaça a junção e rode `npm ci` na worktree). Regra: cada trilha registra no report as dependências novas; o controlador reinstala no repo principal.

## Regras de conflito
- `server/index.mjs`: cada trilha monta seus routers e serviços num bloco comentado próprio (`// [trilha A] ...` / `// [trilha B] ...`).
- Migrações: trilha A usa `20261206T1xxx_*`, trilha B usa `20261206T2xxx_*` (e `20261207T1xxx`/`T2xxx` se passar da data).
- `src/App.tsx`: rotas novas só em linhas novas; clientes de API novos em arquivos próprios.
- `package.json`/`package-lock.json`: conflito resolvido pelo controlador na integração (`npm install` regenera o lock).
- A integração no fim é sequencial: trilha A mergeada em cima do M2, depois trilha B, testes a cada merge.

## Decisões de abertura
1. **Papéis do processo (spec §4.2):** `server/entry.mjs` com `PULSO_ROLE=api|worker|migrate|all`. `all` (padrão em dev e nos testes) sobe API + worker no mesmo processo; produção usa `api` e `worker` separados. Os testes e2e continuam funcionando porque o worker roda no mesmo processo (`createApp({ worker: 'inline' })` ou equivalente), e os testes que dependem de efeito de job esperam o job (helper `await drainQueues()`).
2. **E-mail em dev/teste:** driver `outbox` (grava em `email_outbox`, não envia). SMTP só com env.
3. **Captcha:** Turnstile atrás de env (`PULSO_TURNSTILE_SECRET`); sem env, desligado.
4. **Modo SaaS:** `PULSO_SAAS=1` liga cadastro aberto e desliga `/api/auth/setup`, Baileys etc. Os testes do modo instalação continuam verdes sem a flag até a remoção definitiva.

## Ordem
- Trilha A: M3a (T1–T4) → M3b (T5–T9) → M4 (T1–T4) → M5a (T1–T4) → M5b (T5–T7)
- Trilha B: M6a (T1–T5) → M6b (T6–T10) → M7a (T1–T4) → M7b (T5–T8) → M8 (T1–T7)
- Depois: M10 (T1–T5, T7; T6 opcional) e M11-T1/T2 (o que não depende da VPS).
