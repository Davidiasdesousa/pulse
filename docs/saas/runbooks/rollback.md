# Runbook: rollback de uma versão

O rollback é **subir a imagem anterior**. As migrações nunca voltam: não há migração "down". O que torna isso seguro é a regra **expand/contract** (spec D5): nenhuma migração quebra a versão anterior da API.

O pipeline (imagem `bioleitura:<sha>` no GHCR, deploy pelo webhook do Coolify) é da M9b-T2 e a aplicação no Coolify é da M9a-T3. Tudo o que depende deles está marcado **[a confirmar na M9]**.

## 1. A regra que permite voltar

| Etapa | O que pode ter | A versão anterior aguenta? |
|---|---|---|
| **expand** | `CREATE TABLE`, `ADD COLUMN` com default ou nula, índice novo, backfill | sim: o código antigo ignora o que não conhece |
| **contract** | `DROP COLUMN`, `DROP TABLE`, `SET NOT NULL`, `RENAME`, FK nova, troca de tipo | só se a versão anterior **já não usava** o que mudou |

Por isso a contract entra **numa versão depois** daquela que parou de usar a coluna, quando ela já está estável em produção. A única exceção registrada é a M6-T1 (`20261206T2000_contas_expand` e `20261206T2001_contas_contract` no mesmo release), válida só até o primeiro deploy de produção (Registro de decisões, 06/12/2026).

Na revisão de cada PR com migração, confira o arquivo: se tem algo da linha "contract", a versão anterior em produção precisa já estar sem uso daquilo.

## 2. Antes de cada deploy com migração

1. Veja o que vai ser aplicado. No banco de produção:

   ```sql
   SELECT id, applied_at FROM schema_migrations ORDER BY id DESC LIMIT 10;
   ```

   No repositório da versão nova: `ls server/migrations`. A diferença é o que o pre-deployment vai aplicar.
2. Classifique cada migração nova (expand ou contract, seção 1). Com contract, anote no PR por que a versão anterior aguenta.
3. Tire um dump na hora ([restauração, seção 2](restauracao.md#2-backup-manual-antes-de-uma-operação-arriscada)) ou confira que o backup da última hora existe [a confirmar na M9].
4. Anote o tag da imagem que está no ar (é para ela que se volta) [a confirmar na M9: onde o Coolify mostra o tag atual].

O runner (`server/migrate.mjs`) roda todas as migrações pendentes **numa transação só**, com trava (`pg_advisory_xact_lock`) e `lock_timeout` de 30 s. Se uma falhar, nenhuma fica aplicada e o comando sai com código 1. O pre-deployment do Coolify (`PULSO_ROLE=migrate`) falhando deve abortar o deploy e deixar a versão antiga no ar [a confirmar na M9].

## 3. Quando voltar

Volte quando a versão nova, logo depois do deploy:

- dá 5xx em rotas que funcionavam, ou o `GET /api/ready` não fica 200;
- quebra um fluxo crítico (login, agenda, recepção, envio do WhatsApp, webhook do Asaas);
- e a correção não é óbvia em minutos.

Prefira corrigir para a frente (nova versão) quando o problema é pequeno e isolado, ou quando a versão nova aplicou uma contract que a anterior não aguenta (seção 5).

## 4. Como voltar

1. No Coolify, faça o redeploy da imagem anterior (`bioleitura:<sha-anterior>`) **na api e no worker**, as duas com o mesmo tag [a confirmar na M9]. Versões diferentes na api e no worker podem divergir no formato dos jobs.
2. O pre-deployment da imagem antiga roda `PULSO_ROLE=migrate` e responde `nada a aplicar`: ela só conhece os arquivos dela, e as linhas das migrações mais novas em `schema_migrations` não atrapalham.
3. Confira `GET /api/ready` = 200, faça login e abra a agenda de uma clínica de teste. Acompanhe o `/superadmin/sistema` por alguns minutos (falhas na fila).
4. Anote no [runbook de incidente](incidente.md): versão que saiu, versão que voltou, horário e motivo.

Para ensaiar localmente com Docker (mesmo caminho, sem o Coolify):

```bash
git checkout <sha-anterior>
docker build -t pulso:<sha-anterior> .
docker run --rm -e DATABASE_URL=postgres://... -e PULSO_ROLE=migrate pulso:<sha-anterior>     # esperado: "nada a aplicar"
docker run -d --name pulso-api -p 4320:4320 -e DATABASE_URL=postgres://... -e PULSO_ROLE=api \
  -e NODE_ENV=production -e PULSO_SECRET_KEY=... -e PULSO_STORAGE=... pulso:<sha-anterior>
```

Com `PULSO_SAAS=1`, `NODE_ENV=production` e `PULSO_PUBLIC_URL` em https, o boot também exige `PULSO_TRUST_PROXY` como número de saltos (ex.: `1`) ou IP/CIDR do proxy (ex.: `10.0.0.0/8`) e recusa `true`/`false` (revisão M11). Em produção no SaaS o boot também exige `PULSO_SECRET_KEY` válida (a mesma na api e no worker). No ensaio local com http, nada disso é exigido.

No compose de dev: `docker compose -f docker-compose.dev.yml --profile stack up -d --build` sobe `migrate`, duas APIs e o worker da árvore atual.

## 5. Quando a imagem anterior não basta

- **A versão nova aplicou uma contract que a anterior usa** (coluna apagada, `NOT NULL` que o código antigo não preenche): voltar a imagem quebra também. Corrija para a frente; se não der, volte o banco pelo dump do passo 2.3 ([restauração](restauracao.md)) e aceite a perda do que foi gravado depois.
- **A versão nova estragou dados** (backfill errado, gravação incorreta): a imagem anterior não conserta dado. Decida entre um script de correção (testado antes num dump restaurado) e a restauração.
- **Migração que travou o banco** (índice grande sem `CONCURRENTLY`, `ALTER` com trava longa): ela cai pelo `lock_timeout` de 30 s ou roda até o fim. Índice novo em tabela grande segue a regra da M12-T9: `CREATE INDEX CONCURRENTLY` à mão antes do deploy e a migração com `CREATE INDEX IF NOT EXISTS` do mesmo nome.

## 6. Alavancas sem rollback

Algumas mudanças se desligam por variável de ambiente, sem trocar a imagem (redeploy só com a env nova):

| Variável | Efeito |
|---|---|
| `PULSO_PURGE_REAL=0` (worker) | o purge das contas canceladas fica só no ensaio |
| `PULSO_WA_PROVIDERS` | limita os provedores de WhatsApp que as clínicas veem |
| `PULSO_WA_SEND_INTERVAL_MS` | aumenta o intervalo entre envios por instância |
| `PULSO_DEMO=0` | desliga a clínica de demonstração |
