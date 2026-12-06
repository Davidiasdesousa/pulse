# Runbook: fila acumulada (pg-boss)

A fila mora no próprio Postgres, no schema `pgboss` (D7). A api só enfileira. O worker (`PULSO_ROLE=worker`) consome e roda os crons. Filas, tentativas e prazos: `server/jobs/boss.mjs` (`QUEUES`, `QUEUE_OPTIONS`, `DEAD_LETTER`).

Os comandos SQL e os trechos em Node abaixo foram conferidos num banco de dev migrado em 06/12/2026. Rode os trechos em Node na pasta do app (no repositório ou dentro do container da api/worker, em `/app` [a confirmar na M9: nome do container e acesso ao terminal pelo Coolify]), com o `DATABASE_URL` do banco.

## 1. Sintomas

- `/superadmin/sistema`: coluna **pendentes** crescendo, **falhas** maior que 0 ou algo na fila de falhas (`*.dead`).
- IA que não responde, mensagem do WhatsApp em "enviando…" por minutos, e-mail que não chega, webhook da clínica atrasado.
- `GET /api/ready` responde 503 (a fila não está de pé, ou o Postgres caiu).
- Alerta de "fila com falhas > 0" do monitor (M9b-T3) [a confirmar na M9].

## 2. Diagnóstico

**O worker está vivo?** Cada processo que consome a fila grava um batimento a cada 30 s em `worker_heartbeats` (revisão M11). O `GET /api/ready` responde `"worker": "ok"` ou `"stale"` (sem batimento há mais de 2 min; a API continua pronta) e o `/superadmin/sistema` mostra cada processo. Pelo banco:

```sql
SELECT host, pid, role, started_at, seen_at FROM worker_heartbeats ORDER BY seen_at DESC;
-- o registro do próprio pg-boss, com o batimento dele:
SELECT host, pid, application_name, heartbeat_on, stopped_on
  FROM pgboss.instance WHERE stopped_on IS NULL ORDER BY heartbeat_on DESC;
```

Sem linha, ou com `seen_at` parado há minutos: o worker caiu ou travou. Veja os logs dele e reinicie (seção 4). O healthcheck da imagem no papel worker confere o batimento do próprio container (`scripts/healthcheck.mjs`): o worker com o event loop preso fica `unhealthy`.

**O que está acumulado** (só o que já podia rodar; job com `start_after` no futuro é agendado, não atraso):

```sql
SELECT name, state, count(*) FROM pgboss.job GROUP BY 1, 2 ORDER BY 1, 2;

SELECT name, count(*), min(created_on), max(now() - start_after) AS espera
  FROM pgboss.job WHERE state IN ('created', 'retry') AND start_after <= now()
 GROUP BY 1 ORDER BY 3;
```

Atrasos que são normais: `ai.reply` espera o `debounceSec` da clínica, a guarda do `storage.del` roda 15 min depois do upload e o `tenant.purge` real sai dias depois do aviso.

**Jobs presos em `active`:**

```sql
SELECT name, id, started_on, now() - started_on AS ha, retry_count
  FROM pgboss.job WHERE state = 'active' ORDER BY started_on LIMIT 20;
```

O pg-boss devolve à fila o job que passa do `expireInSeconds` (o `sus.sync` também tem batimento de 60 s). Um job `active` muito além do prazo indica um worker morto sem supervisão.

**Falhas recentes** (o `output` traz o erro; não copie o `data`, que tem dado pessoal):

```sql
SELECT name, id, retry_count, completed_on, left(output::text, 300) AS erro
  FROM pgboss.job WHERE state = 'failed' ORDER BY completed_on DESC LIMIT 20;

SELECT name, count(*), min(created_on) FROM pgboss.job WHERE name LIKE '%.dead' GROUP BY 1;
```

O `sus.sync` que falha termina como `completed` com `output->>'falhou' = 'true'` (o `/system` soma essas aos últimos 7 dias).

**Crons** (um disparo por horário, mesmo com dois workers):

```sql
SELECT name, cron, timezone, sent_on FROM pgboss.schedule ORDER BY name;
```

| Fila | Cron (America/Sao_Paulo) |
|---|---|
| `housekeeping` | minuto 30 de toda hora |
| `secrets.reencrypt` | 04:45 todo dia |
| `sus.sync` | dia 5, 04:00 |
| `billing.daily` | 08:00 todo dia |
| `domains.sync` | a cada 10 min |

## 3. Causas comuns e o que fazer

| Causa | Sinal | O que fazer |
|---|---|---|
| Worker fora do ar | sem instância viva; tudo em `created` | reinicie o worker (seção 4) |
| Postgres lento ou sem conexão | `/api/ready` 503; erros `timeout`/`too many clients` nos logs | veja conexões (`SELECT count(*), state FROM pg_stat_activity GROUP BY 2;`) e o [disco cheio](disco-cheio.md). Limite por processo: `PULSO_PG_POOL_MAX` (padrão 10) |
| Evolution travada | `wa.send` acumulando ou falhando | [Evolution travado](evolution-travado.md) |
| Exportações paradas atrás de um pacote grande | `tenant.export` com `created` esperando e `active` no teto por horas | cada worker gera `PULSO_EXPORT_CONCURRENCY` pacotes ao mesmo tempo (padrão 2). Subir o valor custa memória do worker: até `PULSO_EXPORT_MAX_BYTES` (1 GiB) por pacote |
| Muitas clínicas mandando ao mesmo tempo | `wa.send` com `created` crescendo, a Evolution respondendo normal e `active` sempre no teto | cada worker faz `PULSO_WA_SEND_CONCURRENCY` envios em paralelo (padrão 8; cada um segura o slot pela digitação, até ~4 s). Suba o valor (até 64) e reinicie o worker, ou suba mais um worker. Cada instância continua com um envio por vez |
| SMTP fora | `email.send` em `retry`/`failed`; `/system` mostra os e-mails com falha | confira `PULSO_SMTP_*`; depois reenvie (seção 5) |
| Provedor de IA fora ou chave da clínica errada | `ai.reply` com `failed` | não há retentativa (a resposta pode ter saído). A clínica confere a chave na tela de IA |
| Receptor de webhook da clínica fora | `webhook.deliver` em `retry` e depois `webhook.deliver.dead` | a clínica corrige o endereço; depois reprocesse da fila de falhas (seção 5) |
| Asaas fora | `billing.daily` com falha | roda de novo 10 min depois; cada etapa é idempotente. Se falhar de novo, o cron do dia seguinte cobre |
| Storage fora | `storage.del` em `retry` (até ~8 tentativas, intervalo até 1 h) | confira `/api/ready` e o provedor S3 |

## 4. Reiniciar o worker

- Dev: pare o `npm start` e suba de novo (papel `all`), ou `npm run worker` para só o worker.
- Compose `stack`: `docker compose -f docker-compose.dev.yml --profile stack restart worker`.
- Produção: Restart da aplicação `worker` no Coolify [a confirmar na M9].

No SIGTERM o worker para de pegar jobs e espera os que estão rodando por até 8 s; o `sus.sync` interrompido volta para a fila. Pode reiniciar sem medo de perder job.

## 5. Reprocessar e cancelar

Os trechos usam `createJobs` com `consume: false` (não consome nada, só fala com a fila). Defina `FILA` e `JOB` no ambiente.

**Reprocessar um job com falha** (volta para `retry`):

```bash
FILA=email.send JOB=<id> node --input-type=module <<'EOF'
import { createJobs } from "./server/jobs/boss.mjs";
const jobs = await createJobs({ databaseUrl: process.env.DATABASE_URL, consume: false });
try {
  console.log(await jobs.boss.retry(process.env.FILA, process.env.JOB));
} finally {
  await jobs.stop();
}
EOF
```

**Reprocessar as falhas das últimas 24 h de uma fila:**

```bash
FILA=webhook.deliver node --input-type=module <<'EOF'
import { createJobs } from "./server/jobs/boss.mjs";
const jobs = await createJobs({ databaseUrl: process.env.DATABASE_URL, consume: false });
try {
  const { rows } = await jobs.boss.getDb().executeSql(
    "SELECT id FROM pgboss.job WHERE name = $1 AND state = 'failed' AND completed_on > now() - interval '1 day'",
    [process.env.FILA],
  );
  console.log(rows.length ? await jobs.boss.retry(process.env.FILA, rows.map((r) => r.id)) : "nada a reprocessar");
} finally {
  await jobs.stop();
}
EOF
```

Não reprocesse `ai.reply` (a resposta pode ter saído) nem `wa.send` antigo (a mensagem pode ter saído; a conversa mostra "não enviada" e o atendente reenvia).

**Reprocessar da fila de falhas** (`webhook.deliver.dead`, `wa.inbound.dead`): o job morto tem o mesmo `data` do original. O trecho enfileira de novo na fila original e apaga o morto:

```bash
FILA=wa.inbound.dead JOB=<id> node --input-type=module <<'EOF'
import { createJobs } from "./server/jobs/boss.mjs";
const jobs = await createJobs({ databaseUrl: process.env.DATABASE_URL, consume: false });
try {
  const { rows } = await jobs.boss.getDb().executeSql("SELECT data FROM pgboss.job WHERE name = $1 AND id = $2", [process.env.FILA, process.env.JOB]);
  if (!rows[0]) throw new Error("job não encontrado");
  console.log("novo job", await jobs.enqueue(process.env.FILA.replace(/\.dead$/, ""), rows[0].data));
  console.log(await jobs.boss.deleteJob(process.env.FILA, process.env.JOB));
} finally {
  await jobs.stop();
}
EOF
```

O `wa.inbound` é idempotente pelo id da mensagem, então reprocessar não duplica. O job reenfileirado assim sai sem o grupo por contato (`group`): a ordem com outras mensagens do mesmo contato não é garantida. Para o `webhook.deliver`, o receptor da clínica recebe o evento de novo com o mesmo `eventId`.

**Reenviar um e-mail que falhou** (linha `failed` na `email_outbox`; o envio confere que ela não foi enviada):

```bash
JOB_EMAIL=<eml_...> node --input-type=module <<'EOF'
import { createJobs } from "./server/jobs/boss.mjs";
const jobs = await createJobs({ databaseUrl: process.env.DATABASE_URL, consume: false });
try {
  console.log(await jobs.enqueue("email.send", { id: process.env.JOB_EMAIL }));
} finally {
  await jobs.stop();
}
EOF
```

Links que vencem (redefinição de senha, exportação) podem ter vencido. Nesse caso a pessoa pede de novo pela tela.

<a id="5-cancelar"></a>**Cancelar um job** (sai da fila sem rodar; `jobs.boss.resume(FILA, JOB)` desfaz):

```bash
FILA=wa.send JOB=<id> node --input-type=module <<'EOF'
import { createJobs } from "./server/jobs/boss.mjs";
const jobs = await createJobs({ databaseUrl: process.env.DATABASE_URL, consume: false });
try {
  console.log(await jobs.boss.cancel(process.env.FILA, process.env.JOB));
} finally {
  await jobs.stop();
}
EOF
```

Cancelar `wa.send` deixa a mensagem em `queued`; a limpeza de hora em hora a marca "não enviada" depois de 10 min. Nunca cancele `tenant.purge` ou `tenant.export` sem registrar o motivo na auditoria da conta: para segurar o purge real de todas as contas, use `PULSO_PURGE_REAL=0` no worker (só o ensaio roda). Em `saas/m10` a variável só impede o cron de agendar o purge real; com a correção `c9cdb74` (`saas/m10y`, ainda sem merge) ela também faz o purge real que já estava na fila abortar, com auditoria.

## 6. Depois

- Confira no `/superadmin/sistema` que pendentes e falhas voltaram ao normal.
- Se a causa foi de fora (SMTP, Asaas, Evolution, provedor de IA), anote no [runbook de incidente](incidente.md).
- Fila de falhas guarda 14 dias (`OPCOES_MORTAS`); job concluído some em 1 dia (7 dias para `sus.sync`, `housekeeping`, `billing.daily`, `storage.del`, `secrets.reencrypt`; 30 dias para `tenant.*`).
