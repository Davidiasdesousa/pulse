# Runbook: backup e restauração (Postgres e storage)

Meta da spec (critério 7): **RPO ≤ 1 h e RTO ≤ 4 h**. O backup agendado é do Coolify (pg_dump de hora em hora para um bucket S3 separado, retenção de 30 dias, DUVIDAS Q21) e entra na M9b-T1. Tudo o que depende do Coolify ou da VPS está marcado **[a confirmar na M9]**.

Os comandos abaixo foram conferidos no Postgres de dev (`pulso-pg-dev`) em 06/12/2026: `pg_dump -Fc`, `pg_restore` num banco novo, `npm run migrate` respondendo `nada a aplicar` e `npm run schema:diff` com `0 diferenças`.

## 1. O que precisa de backup

| Item | Onde fica | Como volta |
|---|---|---|
| Banco do app (`pulso`), com o schema `pgboss` da fila | Postgres 17 (`DATABASE_URL`) | pg_dump/pg_restore (seção 3) |
| Banco da Evolution (`evolution`) | Postgres da Evolution | pg_dump/pg_restore. Sem ele, as clínicas leem o QR de novo |
| Sessões da Evolution | volume `/evolution/instances` (dev: `pulso-evolution-instances`) | cópia do volume [a confirmar na M9] |
| Arquivos das clínicas (exames, anexos, fotos, mídia, pacotes de exportação) | `PULSO_STORAGE=s3`: bucket privado. `local`: `PULSO_STORAGE_DIR` (padrão `data/storage`) | versão do bucket ou cópia da pasta (seção 4) |
| Chave mestra `PULSO_SECRET_KEY` | segredos do Coolify [a confirmar na M9] | cópia **fora** do backup do banco (cofre de senhas do Davi). Sem ela os segredos cifrados das clínicas não abrem ([rotação de chaves](rotacao-de-chaves.md)) |
| Base DATASUS (`data/sus.sqlite`) | volume `data/` da api e do worker | não precisa de backup: o job `sus.sync` baixa de novo (Radar SUS > sincronizar, ou o cron do dia 5) |
| Variáveis de ambiente | Coolify [a confirmar na M9] | exportar a lista (sem valores) a cada mudança; os valores ficam no cofre |

## 2. Backup manual (antes de uma operação arriscada)

Antes de migração grande, rollback ou purge manual, tire um dump na hora:

```bash
pg_dump "$DATABASE_URL" -Fc -f pulso-$(date +%Y%m%dT%H%M).dump
```

No dev, o Postgres está no container:

```bash
docker exec pulso-pg-dev pg_dump -U pulso -d pulso -Fc -f /tmp/pulso.dump
docker cp pulso-pg-dev:/tmp/pulso.dump .
```

Em produção, o "Backup now" do recurso de banco do Coolify faz o mesmo e manda para o bucket [a confirmar na M9].

## 3. Restaurar o Postgres

Restaure **sempre num banco novo** e troque o `DATABASE_URL` depois de conferir. Nunca restaure por cima do banco em uso.

1. **Pare a escrita.** Pare o worker primeiro e depois a api (no Coolify: Stop nas duas aplicações [a confirmar na M9]). Se a api ainda responde, avise as clínicas (seção "Comunicação" do [runbook de incidente](incidente.md)).
2. **Baixe o dump** do horário escolhido no bucket de backups [a confirmar na M9: nome do bucket e caminho dos arquivos do Coolify].
3. **Crie o banco novo e restaure:**

   ```bash
   createdb --maintenance-db="postgres://<usuario>:<senha>@<host>:5432/postgres" pulso_restaurado
   pg_restore -d "postgres://<usuario>:<senha>@<host>:5432/pulso_restaurado" --no-owner --exit-on-error pulso-AAAAMMDDTHHMM.dump
   ```

   No dev: `docker exec pulso-pg-dev createdb -U pulso pulso_restaurado` e `docker exec pulso-pg-dev pg_restore -U pulso -d pulso_restaurado --no-owner --exit-on-error /tmp/pulso.dump`.

4. **Confira o schema** com o código da versão que vai rodar:

   ```bash
   DATABASE_URL=postgres://.../pulso_restaurado npm run migrate        # esperado: "nada a aplicar" (ou as migrações mais novas que o dump)
   DATABASE_URL=postgres://.../pulso_restaurado npm run schema:diff    # esperado: "0 diferenças"
   ```

   Dentro da imagem (o `Dockerfile` copia `server/` e `scripts/`), os mesmos comandos são `PULSO_ROLE=migrate node server/entry.mjs` e `node scripts/schema-diff.mjs`, com o `DATABASE_URL` do banco restaurado.

5. **Confira os dados.** Contagens rápidas para comparar com o que se espera do horário do dump:

   ```sql
   SELECT (SELECT count(*) FROM accounts) AS contas, (SELECT count(*) FROM clinics) AS clinicas,
          (SELECT max(created_at) FROM appointments) AS ultima_consulta, (SELECT max(created_at) FROM wa_messages) AS ultima_msg;
   ```

6. **Fila antes de ligar o worker.** O dump traz os jobs que estavam pendentes naquele horário. Alguns já tinham sido feitos depois do dump e seriam feitos de novo (mensagem de WhatsApp, e-mail, webhook):

   ```sql
   SELECT name, state, count(*), min(created_on) FROM pgboss.job
    WHERE state IN ('created', 'retry', 'active') GROUP BY 1, 2 ORDER BY 1;
   ```

   Para `wa.send`, `email.send` e `webhook.deliver` criados antes do horário do dump, decida caso a caso. Para cancelar, use o [runbook da fila](fila-acumulada.md#5-cancelar).
7. **Troque o `DATABASE_URL`** da api e do worker para o banco restaurado [a confirmar na M9: no recurso de banco do Coolify, o caminho pode ser renomear o banco em vez de trocar a URL].
8. **Suba a api** e confira `GET /api/ready` = 200. Depois **suba o worker** e acompanhe `/superadmin/sistema`.
9. **Cobrança:** os webhooks do Asaas entre o dump e agora se perderam. A reconciliação diária (`billing.daily`, passo 4, `listPayments`) recupera os pagamentos. Trocas de plano e cancelamentos no intervalo precisam ser conferidos no painel do Asaas, conta por conta, contra Superadmin > Cobrança.
10. **WhatsApp:** mensagens que chegaram entre o dump e agora ficaram só no celular da clínica. A Evolution não reenvia eventos antigos.
11. Registre no [runbook de incidente](incidente.md) (pós-mortem): horário do dump, RPO real (quanto se perdeu) e RTO real (do início ao `/api/ready` 200).

## 4. Restaurar os arquivos (storage)

O banco aponta para os arquivos pela chave (`clinics/<clinicId>/<area>/<id>.<ext>`). Restaurar o banco para um horário e o storage para outro deixa:

- arquivo no storage sem linha no banco (inofensivo: ocupa espaço);
- linha no banco sem arquivo (o download dá 404). Esse é o caso a evitar: o storage tem que ser **do mesmo horário ou mais novo** que o dump.

**`PULSO_STORAGE=s3`:** o bucket de arquivos tem versionamento ligado (M9b-T1) [a confirmar na M9: provedor e se ele permite restaurar por data]. Com o MinIO Client (`mc`, já dentro da imagem `coollabsio/minio` do compose):

```bash
mc alias set origem <PULSO_S3_ENDPOINT> <access-key> <secret-key>
mc ls --versions origem/<bucket>/clinics/<clinicId>/          # versões de uma clínica
mc cp --version-id <id> origem/<bucket>/<chave> origem/<bucket>/<chave>   # volta uma versão
mc mirror --overwrite origem/<bucket> destino/<bucket-novo>    # cópia inteira para outro bucket
```

**`PULSO_STORAGE=local`:** a pasta é um volume. Copie a cópia de segurança de volta com a api e o worker parados (`tar -xzf storage-AAAAMMDD.tar.gz -C <PULSO_STORAGE_DIR>`). O backup dessa pasta não é feito pelo Coolify [a confirmar na M9: em produção a escolha do D9 é s3; `local` só serve com um volume e uma cópia agendada].

Depois de restaurar, confira uma amostra: abra um exame e uma foto do site de duas clínicas.

## 5. Teste de restauração mensal

O go/no-go exige uma restauração testada **nos últimos 30 dias**. Uma vez por mês:

1. Pegue o backup mais recente do bucket de backups [a confirmar na M9].
2. Siga a seção 3 (passos 3 a 5) num banco descartável (`pulso_teste_restauracao`), **sem** trocar o `DATABASE_URL` de produção. Cronometre do download ao `schema:diff`.
3. Suba uma api apontando para ele, numa porta local, sem worker (`PULSO_ROLE=api`, `NODE_ENV=production`, mesmas `PULSO_SECRET_KEY` e `PULSO_STORAGE`, mas com o storage em modo leitura ou num bucket copiado [a confirmar na M9]) e confira `/api/ready` e o login de uma conta de teste.
4. Restaure um arquivo do storage (seção 4) e abra.
5. Apague o banco descartável (`DROP DATABASE pulso_teste_restauracao;`).
6. Anote a linha abaixo.

| Data | Backup usado (horário) | Tempo até `schema:diff` | Resultado | Quem |
|---|---|---|---|---|
| 06/12/2026 | dump de um banco de dev recém-migrado (ensaio dos comandos, **não vale** para o go/no-go) | menos de 1 min | `nada a aplicar`, `0 diferenças` | agente M11a |

## 6. Restaurar uma clínica só

Não há ferramenta para restaurar uma clínica sem voltar o banco inteiro. O caminho é restaurar o dump num banco à parte (seção 3, passos 3 e 4) e copiar as linhas da clínica à mão, tabela por tabela, com o `clinic_id` dela. Isso é trabalho de horas e com risco: só com o pedido do dono da clínica por escrito e com um dump do banco atual antes (seção 2).
