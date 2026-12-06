# Medição de desempenho local (M2-T8)

Primeira medição do app já só em Postgres, com 3 meses de operação da clínica demo. Serve de linha de base: o que passar de 200 ms de p95 vira tarefa no M12 (abaixo).

## Como reproduzir

```bash
PULSO_TEST_DATABASE_URL=postgres://pulso:pulso@127.0.0.1:5434/postgres npm run perf:smoke
```

O `scripts/perf-smoke.mjs` cria `pulso_perf_<rand>`, roda o `popular-3-meses` (que migra e semeia), sobe o `createApp` numa porta efêmera, entra pelo `demo-login`, gera uma chave de API de leitura e mede cada rota: 5 chamadas de aquecimento, depois 200 com concorrência 1 e 200 com concorrência 10. No fim apaga o banco. Opções: `--n=200`, `--conc=10`.

## Ambiente e ressalvas

- Data: 2026-12-06. Commit base: `e95d2e7` (branch `saas/m2`).
- Máquina: Windows 11, Intel Core i5-13400F (10 núcleos, 16 threads), 23,8 GB de RAM, Node 24.16.
- Postgres 17.12 num container Docker (`pulso-pg-dev`, porta 5434), na mesma máquina. Cliente, app e banco disputam a mesma CPU, e o `fetch` do próprio script também.
- **Ressalva: outras frentes de trabalho rodaram testes nesse mesmo Postgres durante a medição.** Os números têm ruído (principalmente os máximos e as rodadas com concorrência 10). Vale como ordem de grandeza e para achar o que é estruturalmente lento, não como benchmark. Foi uma única execução.
- Sem rede entre cliente e app (loopback), sem TLS, sem proxy. Em produção soma-se a latência de rede.
- Pool do app: o padrão de `pgPoolOptions`. Sem cache de nada nas rotas medidas.

Volume do banco medido (clínica demo): 439 pacientes ativos, 820 agendamentos, 34 contatos e 102 mensagens de WhatsApp, 29 propostas, 0 contratos, cerca de 2.500 transações. A rota de contratos foi medida com a lista vazia e a de mensagens com uma conversa curta, então esses dois tempos são o piso. O banco é pequeno para um SaaS: serve para achar planos ruins, e o custo real cresce com o tamanho.

## Resultado

Tempos em ms. `c1` é uma chamada por vez, `c10` são 10 em paralelo. 200 chamadas por célula. Nenhuma resposta fora de 200.

| Rota | Caminho | c1 p50 | c1 p95 | c1 máx | c10 p50 | c10 p95 | c10 máx |
|---|---|---:|---:|---:|---:|---:|---:|
| Pacientes: lista | `/api/admin/patients` | 196.9 | **228.2** | 650.4 | 383.0 | **573.3** | 648.1 |
| Pacientes: busca | `/api/admin/patients?search=ana` | 190.1 | **223.5** | 249.7 | 316.4 | **418.7** | 486.5 |
| Agenda: dia | `/api/admin/appointments?date=` | 11.0 | 23.8 | 71.8 | 35.2 | 55.2 | 61.3 |
| Agenda: semana | `/api/admin/appointments?from=&to=` | 14.2 | 26.7 | 35.9 | 61.4 | 83.4 | 91.2 |
| CRM/funil | `/api/admin/overview` | 30.7 | 49.8 | 73.2 | 149.5 | **207.6** | 213.4 |
| Fila do dia | `/api/admin/fila` | 8.3 | 15.1 | 26.3 | 18.0 | 24.3 | 26.4 |
| Financeiro: resumo | `/api/admin/finance/summary` | 13.0 | 23.0 | 47.3 | 61.6 | 78.2 | 83.7 |
| Financeiro: caixa | `/api/admin/finance/painel` | 14.3 | 26.5 | 41.5 | 29.4 | 57.8 | 67.8 |
| Relatório de gestão | `/api/admin/reports/month` | 16.0 | 23.5 | 34.9 | 50.0 | 69.7 | 95.8 |
| Contratos | `/api/admin/contracts` | 8.8 | 16.8 | 22.6 | 27.5 | 67.0 | 83.6 |
| WhatsApp: conversas | `/api/admin/whatsapp/conversations` | 22.5 | 40.1 | 56.0 | 25.8 | 48.1 | 56.9 |
| WhatsApp: mensagens | `/api/admin/whatsapp/conversations/:id/messages` | 11.2 | 17.3 | 25.1 | 23.6 | 41.9 | 70.7 |
| Site público | `/api/public/clinic/:slug` | 7.7 | 13.8 | 27.9 | 26.7 | 32.1 | 35.1 |
| Horários livres públicos | `/api/public/clinic/:slug/slots?days=7` | 5.5 | 8.2 | 22.4 | 26.5 | 45.8 | 61.8 |
| Propostas | `/api/admin/proposals` | 8.8 | 14.0 | 34.9 | 40.9 | 55.7 | 71.9 |
| API v1: pacientes | `/api/v1/patients` | 10.6 | 15.1 | 22.2 | 44.4 | 155.9 | 258.1 |

Em negrito, o que passa de 200 ms de p95.

## Análise

Quase tudo responde em menos de 30 ms de p95 com uma chamada por vez e em menos de 100 ms com 10 em paralelo. Fora disso:

### 1. Lista e busca de pacientes (`GET /api/admin/patients`): 190 ms de p50

A busca usa a mesma consulta (o filtro é feito em JavaScript depois de trazer todos os pacientes), então os dois tempos são o mesmo problema. Com 10 em paralelo o p95 chega a 570 ms: a rota consome a CPU do banco e o servidor engasga.

`EXPLAIN (ANALYZE, BUFFERS)` da consulta (194 ms de execução, 98 mil buffers lidos):

- O `SELECT` tem 8 subconsultas correlacionadas por paciente (439 pacientes, então 439 execuções de cada, o padrão N+1 dentro do SQL).
- Três delas fazem **Seq Scan em `appointments`** (contagem de agendamentos, próximo agendamento) e uma em **`transactions`** (total pago), cada uma lendo a tabela inteira por paciente: 2 x 28,9 mil + 34,2 mil buffers. Só essas quatro somam cerca de 92 mil dos 98 mil buffers e a maior parte dos 194 ms.
- Causa: não existe índice por `patient_id` em `appointments` nem em `transactions`. Só há `(clinic_id, starts_at)` e `(professional_id, starts_at)` em `appointments`, e `(clinic_id, status, due_date)` em `transactions`. Em `proposals` e `wa_contacts` também há Seq Scan, mas as tabelas são pequenas (30 e 34 linhas) e hoje não pesam.
- A rota também não tem paginação: devolve todos os pacientes da clínica e filtra em memória.
- O custo cresce com pacientes x (agendamentos + transações). Uma clínica com 10 vezes mais dados ficaria na casa de segundos.

Correção provável: índices `appointments(patient_id)` (ideal: `(patient_id, starts_at)` parcial por status) e `transactions(patient_id)`; trocar as subconsultas por um `LEFT JOIN` com `GROUP BY`/`LATERAL` agregado por paciente; levar a busca e a paginação para o SQL.

### 2. CRM/funil (`/api/admin/overview`): 207 ms de p95 só com 10 em paralelo

Com uma chamada por vez fica em 50 ms. É a rota mais pesada depois de pacientes (muitas agregações para montar o painel). Ainda não é N+1 provado: precisa de `EXPLAIN` das consultas internas (funil, resumo do dia, receita) antes de mexer. Provável que melhore sozinha com os índices de `appointments`.

### 3. API v1 de pacientes: 156 ms de p95 com 10 em paralelo (258 ms de máximo)

Com uma chamada por vez são 15 ms. O salto só com concorrência combina com ruído da máquina (outras frentes rodando no mesmo Postgres) e um primeiro pico; abaixo do limite de 200 ms, então só foi anotada, sem tarefa. Vale repetir a medição num ambiente quieto.

### O que não é problema hoje

Agenda, fila, financeiro, relatório de gestão, WhatsApp, site público e horários livres ficam todos abaixo de 100 ms de p95 mesmo com concorrência 10. A rota de contratos precisa ser remedida com dados (a base demo não tem contratos).

## Tarefas criadas no M12

Registradas em `docs/saas/BACKLOG.md`:

- **M12-T7:** lista e busca de pacientes: índices `appointments(patient_id, ...)` e `transactions(patient_id)`, agregados por `JOIN`/`LATERAL` no lugar das 8 subconsultas e busca/paginação no SQL. Meta: p95 abaixo de 50 ms com c1 e abaixo de 150 ms com c10 no mesmo volume.
- **M12-T8:** `overview` (CRM/funil): `EXPLAIN ANALYZE` das consultas internas depois da M12-T7 e, se ainda passar de 200 ms de p95 com c10, agregar no SQL ou cachear por alguns segundos. Remedir também contratos (com dados) e a API v1 de pacientes num ambiente quieto.
