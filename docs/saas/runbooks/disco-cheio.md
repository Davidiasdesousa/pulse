# Runbook: disco cheio

A VPS tem 100 GB de NVMe (spec §1) e divide o disco entre o Coolify, o Postgres do app, o Postgres da Evolution, as imagens Docker, os logs dos containers e, se `PULSO_STORAGE=local`, os arquivos das clínicas. O alerta de disco acima de 80% vem da M9b-T3 [a confirmar na M9].

Os comandos SQL abaixo foram conferidos num banco de dev em 06/12/2026. Os comandos de sistema são os padrões do Linux e do Docker; os caminhos da VPS ficam para a M9.

## 1. Sintomas

- Alerta do monitor (disco > 80%) [a confirmar na M9].
- `GET /api/ready` 503 e erros 5xx: com o disco cheio, o Postgres recusa escrita (`could not extend file`, `No space left on device`) e pode parar.
- Upload de exame ou foto falhando (storage `local`).
- Deploy falhando no pull da imagem.

## 2. Onde está o espaço

Na VPS:

```bash
df -h                                   # qual partição encheu
docker system df                        # imagens, containers, volumes e cache de build
sudo du -xh --max-depth=1 /var/lib/docker | sort -h | tail
sudo du -xh --max-depth=1 /var/lib/docker/volumes | sort -h | tail     # volumes (Postgres, data/, Evolution)
sudo du -xh --max-depth=1 /data/coolify | sort -h | tail                # backups locais e arquivos do Coolify [a confirmar na M9]
```

No Postgres do app:

```sql
SELECT datname, pg_size_pretty(pg_database_size(datname)) FROM pg_database
 ORDER BY pg_database_size(datname) DESC LIMIT 5;

SELECT n.nspname || '.' || c.relname AS tabela, pg_size_pretty(pg_total_relation_size(c.oid)) AS total
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('public', 'pgboss')
 ORDER BY pg_total_relation_size(c.oid) DESC LIMIT 15;

SELECT pg_size_pretty(sum(size)) AS wal FROM pg_ls_waldir();
SELECT slot_name, active, pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retido FROM pg_replication_slots;
```

Com `PULSO_STORAGE=local`, os arquivos ficam em `PULSO_STORAGE_DIR` (padrão `data/storage`), por clínica:

```bash
du -sh data/storage/clinics/* | sort -h | tail
```

## 3. O que liberar, do mais seguro ao mais arriscado

1. **Cache de build e imagens sem uso.** `docker builder prune -f` e `docker image prune -f` (só as sem tag). **Não** rode `docker image prune -a` sem olhar: ele apaga a imagem da versão anterior, que é o [rollback](rollback.md). Mantenha pelo menos as duas últimas imagens da aplicação.
2. **Logs dos containers.** Veja o tamanho com `sudo du -sh /var/lib/docker/containers/*/*-json.log | sort -h | tail`. Para esvaziar o de um container sem pará-lo: `sudo truncate -s 0 <caminho do -json.log>`. A rotação fixa (`max-size`/`max-file` no daemon do Docker ou no Coolify) é da M9b-T3 [a confirmar na M9].
3. **Backups locais do Coolify.** Se o backup agendado guarda cópia local além do bucket, apague as cópias locais antigas pelo painel do Coolify [a confirmar na M9]. Nunca apague o que só existe localmente.
4. **WAL preso.** WAL grande com um slot de replicação inativo (`active = f` na consulta acima) é um slot esquecido. Só derrube o slot se tiver certeza de que nada o usa: `SELECT pg_drop_replication_slot('<slot>');`. Hoje o projeto não usa replicação (PITR com WAL-G é da M12-T5).
5. **Fila e tabelas de histórico.** O pg-boss apaga os jobs concluídos sozinho (1 a 30 dias, ver [fila acumulada](fila-acumulada.md#6-depois)), e a limpeza de hora em hora apaga sessões vencidas, `rate_limits`, presença e `webhook_logs` com mais de 90 dias. Se `pgboss.job` ou `webhook_logs` estiverem enormes, a causa é um volume anormal (disparo em massa, receptor de webhook em loop): ataque a causa. O espaço de linhas apagadas volta para o Postgres pelo autovacuum, mas não para o disco. Evite `VACUUM FULL` em produção: ele trava a tabela inteira.
6. **Arquivos das clínicas** (`local`): não apague arquivo de clínica. Os pacotes de exportação (`clinics/<id>/exports/`) saem sozinhos: a limpeza de hora em hora apaga o ZIP 24 h depois de o link de 72 h vencer e marca a linha `expired` (`exportacoes_vencidas` no resultado do job `housekeeping`). Se eles estiverem acumulando, a limpeza está falhando no storage (o log do worker diz `pacote vencido ... nao saiu do storage`). Para ver o que está esperando:

   ```sql
   SELECT clinic_id, id, pg_size_pretty(size_bytes::bigint), expires_at FROM tenant_exports
    WHERE status = 'ready' AND expires_at::timestamptz < now() ORDER BY size_bytes DESC LIMIT 20;
   ```

7. **Pacotes do DATASUS** (`PULSO_DATASUS_DIR`, padrão `data/datasus`). Cada `sus.sync` que importa um pacote apaga os antigos e deixa só os 2 mais novos (revisão M11). Download parcial (`*.part-*`) com mais de 1 h sai no começo do próximo `sus.sync`. Se a pasta passou de 2 pacotes, a última importação não terminou: veja o job em `/superadmin/sistema`. Fora de uma sincronização em andamento, dá para apagar à mão os `BDSIA*.exe` mais velhos que os 2 últimos.

## 4. Se o Postgres parou

1. Libere espaço pela seção 3 (itens 1 a 4 não dependem do Postgres).
2. Suba o Postgres de novo (Restart do recurso de banco no Coolify [a confirmar na M9]; no dev, `docker restart pulso-pg-dev`). Ele faz a recuperação sozinho a partir do WAL.
3. Confira `GET /api/ready` = 200 e depois o `/superadmin/sistema`. Jobs que falharam no meio voltam pela retentativa; os que esgotaram estão na [fila acumulada](fila-acumulada.md).
4. Se o Postgres não sobe (arquivo corrompido), vá para o [runbook de restauração](restauracao.md).

## 5. Para não voltar

- Alerta em 80% (M9b-T3) e rotação de logs [a confirmar na M9].
- Arquivos em S3 (`PULSO_STORAGE=s3`, D9) em vez de `local`: o disco da VPS fica só para o Postgres e as imagens.
- Banco crescendo rápido: anote o tamanho mês a mês e avalie mover o Postgres para fora da VPS (M12-T1).
