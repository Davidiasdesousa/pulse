# Pulso SaaS: guia de execução e retomada

Documentos (nesta ordem):

1. [Spec / design](../superpowers/specs/2026-12-05-pulso-saas-design.md): **o quê e por quê**. As decisões D1 a D20 não se reabrem durante a execução.
2. [BACKLOG](BACKLOG.md): **onde estamos**. Estado atual, todas as tarefas, registro de decisões e log.
3. [Plano detalhado M0+M1](../superpowers/plans/2026-12-05-pulso-saas-m0-m1.md): **como**, passo a passo, nos marcos em andamento.
4. [DUVIDAS](DUVIDAS.md): perguntas adiadas, cada uma com o padrão assumido.

## Protocolo de retomada (depois de qualquer parada)

1. Leia a seção **Estado atual** do [BACKLOG](BACKLOG.md).
2. `git status` e `git branch --show-current`. Se houver uma tarefa `[~]`, vá para o branch ou worktree anotado nela.
3. Suba o Postgres de dev (`docker compose -f docker-compose.dev.yml up -d`) e rode `PULSO_TEST_DATABASE_URL=postgres://pulso:pulso@127.0.0.1:5434/postgres npm test` para conferir o estado real do código (desde a M2-T7 a suíte exige Postgres). Se o código e o BACKLOG divergirem, **vale o código**: corrija o BACKLOG e anote no log.
4. Tarefa `[~]` com trabalho pela metade: termine-a. A próxima é a primeira `[ ]` cujas dependências estão todas `[x]`.
5. Se o marco atual ainda não tem plano detalhado em `docs/superpowers/plans/`, escreva-o a partir das fichas do BACKLOG seguindo a skill writing-plans. As fichas já trazem arquivos, interfaces e critérios de aceite, então isso não exige entendimento novo.
6. Execute seguindo a skill subagent-driven-development (ou executing-plans). **Não pare para perguntar:** decida, registre no *Registro de decisões* e siga. Só pare diante de uma operação irreversível, de uma ação sensível de segurança, de algo fora do repositório (push, merge, publicação, VPS) ou de um plano tão quebrado que qualquer caminho seria chute.
7. Ao concluir uma tarefa: marque `[x]` com o commit, acrescente uma linha ao *Log de execução* e atualize **Estado atual**.
8. Uma dúvida nova vai para o [DUVIDAS](DUVIDAS.md) com um padrão assumido e a execução continua com ele.

## Skills superpowers

O plugin está instalado em `~/.claude/plugins/cache/superpowers-marketplace/superpowers/6.4.2/skills/`. Se a sessão não o carregar (aconteceu na sessão do planejamento), leia direto:

| Momento | Skill |
|---|---|
| Executar o plano | `subagent-driven-development/SKILL.md` (+ `implementer-prompt.md`, `task-reviewer-prompt.md`) |
| Tarefas em paralelo | `dispatching-parallel-agents/SKILL.md` + `using-git-worktrees/SKILL.md` |
| Cada tarefa | `test-driven-development/SKILL.md` |
| Bug ou teste vermelho inesperado | `systematic-debugging/SKILL.md` |
| Antes de marcar como concluída | `verification-before-completion/SKILL.md` |
| Plano do próximo marco | `writing-plans/SKILL.md` |
| Fim do marco | `requesting-code-review/SKILL.md` + `finishing-a-development-branch/SKILL.md` |

## Quando paralelizar com sub-agentes

| Momento | O que roda em paralelo | Limite |
|---|---|---|
| M1-T6 | 6 grupos de arquivos (G1 a G6) | Arquivos disjuntos. A integração é sequencial |
| Depois do M2 | Trilha A (M3→M4→M5) ‖ Trilha B (M6→M7→M8); infra (M9a→M9b) só depois do M10 | Regras de conflito no BACKLOG (index.mjs, migrações, App.tsx) |
| Dentro dos marcos | Tarefas marcadas com `‖` no BACKLOG | Até 3 de uma vez (orientação desta sessão: menos de 10 agentes por fluxo) |

Nunca em paralelo: M1-T3/T4/T5 (núcleo compartilhado), a troca para Postgres (M2-T3/T4) e remoções de código (M1-T9, M2-T7).

## Modelo de brief para sub-agente

```
Você implementa a tarefa <ID> do Pulso SaaS, num repositório Node/Express 5 + React.
Leia, nesta ordem: docs/superpowers/specs/2026-12-05-pulso-saas-design.md (seções <x>),
a ficha <ID> em docs/saas/BACKLOG.md e, se houver, o plano detalhado em docs/superpowers/plans/<arquivo>.
Arquivos que são seus: <lista>. Não edite nenhum outro. Se precisar, pare e descreva o que precisaria mudar.
Siga TDD: teste falhando, implementação, teste passando, commit.
Portões obrigatórios antes de terminar: <comandos da ficha>; npm test com 0 falhas.
Commits em português, `tipo(escopo): descrição`, SEM Co-Authored-By e sem assinatura do Claude.
Devolva: commits criados, saída dos portões, decisões tomadas (formato do Registro de decisões) e pendências.
```

## Convenções

- **Branches:** `saas/<marco>` (ex.: `saas/m1`) e `saas/<marco>-<grupo>` para worktrees paralelas. PR para `main` ao fim de cada marco.
- **Commits:** português, `tipo(escopo): descrição`, sem `Co-Authored-By` e sem "Generated with Claude Code".
- **Testes:** unitários em `test/**/*.test.mjs` (`node:test`) e e2e em `scripts/run-tests.mjs`.
- **Migrações:** `server/migrations/AAAAMMDDTHHMM_nome.sql`, sempre expand/contract.
