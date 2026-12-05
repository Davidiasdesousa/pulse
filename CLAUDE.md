# Pulso (fork SaaS)

Este fork está sendo transformado em SaaS multi-tenant (rota B: Postgres, worker, Evolution API, superadmin).

**Antes de qualquer trabalho nessa evolução, leia [docs/saas/README.md](docs/saas/README.md) e siga o protocolo de retomada.** O andamento oficial fica em [docs/saas/BACKLOG.md](docs/saas/BACKLOG.md), e as dúvidas adiadas, com o padrão assumido, em [docs/saas/DUVIDAS.md](docs/saas/DUVIDAS.md). Não reabra decisões da spec: continue a partir da próxima tarefa liberada.

- Testes: `npm test` (linha de base em 05/12/2026: 42 passam, 5 falham; ver M0-T1).
- Commits em português, `tipo(escopo): descrição`, sem `Co-Authored-By` e sem assinatura do Claude.
