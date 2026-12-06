# Pulso (fork SaaS)

Este fork está sendo transformado em SaaS multi-tenant (rota B: Postgres, worker, Evolution API, superadmin).

**Antes de qualquer trabalho nessa evolução, leia [docs/saas/README.md](docs/saas/README.md) e siga o protocolo de retomada.** O andamento oficial fica em [docs/saas/BACKLOG.md](docs/saas/BACKLOG.md), e as dúvidas adiadas, com o padrão assumido, em [docs/saas/DUVIDAS.md](docs/saas/DUVIDAS.md). Não reabra decisões da spec: continue a partir da próxima tarefa liberada.

- Testes: exigem Postgres (`docker compose -f docker-compose.dev.yml up -d`) e `PULSO_TEST_DATABASE_URL=postgres://pulso:pulso@127.0.0.1:5434/postgres npm test`; sem a env o `npm test` para com a instrução. Linha de base em 06/12/2026 (M2-T7): unit 153 passam, 0 falham; e2e 43 passam, 4 pulados (base DATASUS ausente), 0 falham.
- Commits em português, `tipo(escopo): descrição`, sem `Co-Authored-By` e sem assinatura do Claude.
