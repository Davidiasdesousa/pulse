# Runbook: produção no InstaCloud

Desde 07/12/2026 o Pulso (marca Bio Leitura) roda no **InstaCloud**, no projeto **BioLeitura** (`9f4ec790-8d8d-46fa-a6df-7b7157c24caa`), branch `main`. Ele substituiu, no lugar, o app Next.js antigo da Bio Leitura. O Coolify da M9a/M9b deixou de ser o destino (ver o Registro de decisões do BACKLOG, 07/12).

Endereço: **https://prod-main-app-140c31-001x5n6fqsx.compute.instacloud-edge.com** (ainda sem domínio próprio).

## 1. Como está montado

O plano gratuito do InstaCloud não cria serviços novos, então o Pulso usa os serviços que o projeto já tinha:

| Serviço | Tipo | Uso pelo Pulso |
|---|---|---|
| `app` | compute (4 vCPU compartilhadas, 4 GB), **sempre ligado**, porta 4320 | API, painel, sites das clínicas e worker no mesmo processo (`PULSO_ROLE=all`) |
| `db` | Postgres 16 | banco **`pulso`** (criado em 07/12); o banco antigo `instadb` da Bio Leitura ficou intacto |
| `files` | storage S3 (Tigris, `https://t3.storage.dev`) | arquivos das clínicas, com chaves `clinics/<id>/...` e `users/<id>/...`; os arquivos antigos da Bio Leitura continuam no mesmo bucket, com outros prefixos |
| `analysis` | compute | serviço de análise do produto antigo; **o Pulso não usa** (fica parado, dormindo por ociosidade) |

Na frente do `app` estão a **Cloudflare** e a borda do InstaCloud. A borda reescreve o `X-Forwarded-For` com o IP da Cloudflare, e o IP real do cliente chega em `CF-Connecting-IP`. A Cloudflare recusa esse cabeçalho quando é o próprio cliente que o manda (`error code: 1000`).

### Variáveis do `app` (segredos do serviço, `insta secrets set --service compute/app`)

| Variável | Valor | Por quê |
|---|---|---|
| `PULSO_ROLE` | `all` | um contêiner só (sem plano pago não há como criar o `worker` separado) |
| `PULSO_SAAS` | `1` | modo SaaS |
| `PULSO_PUBLIC_URL` | o endereço acima | links dos e-mails e das rotas públicas |
| `PULSO_SECRET_KEY` | 64 hex, gerada no deploy (nunca impressa) | chave mestra do cofre. **Guarde uma cópia fora do InstaCloud**: `insta secrets --service compute/app --print` no seu terminal |
| `PULSO_TRUST_PROXY` | `1` | a borda do InstaCloud (`req.secure`, cookies `__Host-`, HSTS) |
| `PULSO_CLIENT_IP_HEADER` | `cf-connecting-ip` | IP real para os limitadores e a auditoria (conferido em 07/12: grava o IP do cliente, não o da Cloudflare) |
| `PULSO_DATABASE_NAME` | `pulso` | troca só o nome do banco da `DATABASE_URL` ligada |
| `PULSO_STORAGE` | `s3` | o bucket `files` |

**Reaproveitadas da Bio Leitura**, já existentes no `app`: `ASAAS_API_KEY`, `ASAAS_ENVIRONMENT` (hoje `sandbox`), `ASAAS_WEBHOOK_TOKEN`, `SMTP2GO_API_KEY` e `EMAIL_FROM` (remetente `@bioleitura.com.br`). Ligadas pela plataforma: `DATABASE_URL` (do `db`) e `AWS_*` e `BUCKET_NAME` (do `files`). O Pulso lê esses nomes direto, sem cópia.

**Faltam:**
- Turnstile: `TURNSTILE_KEY` e `TURNSTILE_SECRET`. O Pulso aceita esses nomes, mas eles não estão neste projeto.
- Evolution API: `PULSO_EVOLUTION_URL`, `PULSO_EVOLUTION_API_KEY` e `PULSO_EVOLUTION_WEBHOOK_BASE` (o endereço acima), para usar o serviço de WhatsApp que já existe.

As variáveis antigas do Next.js (`NEXTAUTH_*`, `RECAPTCHA_*` e outras) ficaram no `app` só para a volta (seção 4). O Pulso as ignora.

## 2. Publicar uma versão

Pré-requisito: `insta login` feito no seu terminal e a pasta vinculada (`insta agent setup --project 9f4ec790-8d8d-46fa-a6df-7b7157c24caa`, que cria `.insta/`, ignorado pelo git).

1. **Migrações antes do código** (expand/contract): rode da sua máquina, com a credencial injetada e nada gravado em disco:
   ```bash
   PULSO_DATABASE_NAME=pulso insta run --service compute/app -- node server/migrate.mjs
   ```
   (No PowerShell: `$env:PULSO_DATABASE_NAME='pulso'` antes.) A saída lista as migrações aplicadas, ou "nada a aplicar".
2. **Checagem local**: `insta build . --port 4320`. O veredito tem de ser `deployable`.
3. **Deploy**: `insta deploy . --group app --port 4320`. O build roda no InstaCloud; a saída termina em `deployed <imagem@sha256:...> -> <endereço>`. **Anote a imagem** (é o que permite voltar a esta versão).
4. **Conferir**: `curl <endereço>/api/ready` deve responder `{"ok":true,...,"worker":"ok"}`. Um deploy aceito ainda não prova que o app atende: espere o 200.

Uma variável nova (`insta secrets set NOME valor --service compute/app`) já reinicia o `app` sozinha. Não faça um `restart` depois, porque seria uma segunda troca.

## 3. Operação

| Para quê | Comando |
|---|---|
| Estado do contêiner | `insta compute status app` |
| Logs | `insta compute logs app --since 1h` |
| Comando único no contêiner (≤ 180 s, sem shell) | `insta compute exec app -- <comando>` |
| psql no banco do Pulso | `psql "$(insta postgres url)"` e depois `\c pulso` |
| Criar o superadmin | `insta run --service compute/app -- node scripts/superadmin.mjs --email <seu-email> --role owner --nome "<nome>" --senha '<senha forte>'` (no PowerShell, defina antes `$env:PULSO_DATABASE_NAME='pulso'`) |
| Uso e custo | `insta billing` |

## 4. Voltar ao Bio Leitura antigo (rollback da substituição)

A última imagem do app antigo é `728301184821.dkr.ecr.us-east-1.amazonaws.com/insta-compute-builds-us-east-1@sha256:702ef5ed1a3ab5165a507236185f1d5ebaf2e4993a1b27fadf1725090a90a079`, na porta **8080**. Antes da troca, o app estava **parado** (desde 21/11/2026).

```bash
insta deploy --image 728301184821.dkr.ecr.us-east-1.amazonaws.com/insta-compute-builds-us-east-1@sha256:702ef5ed1a3ab5165a507236185f1d5ebaf2e4993a1b27fadf1725090a90a079 --group app --port 8080
insta compute stop app   # se a ideia for voltar ao estado de antes (parado)
```

As variáveis e o banco `instadb` do app antigo não foram tocados. O banco `pulso` e os arquivos do Pulso no bucket continuam onde estão.

Para voltar a uma **versão anterior do Pulso**, faça `insta deploy --image <imagem anotada no passo 2.3> --group app --port 4320`. Uma migração que já rodou não volta sozinha (ver [rollback.md](rollback.md)).

## 5. Limites conhecidos (plano gratuito)

- **API e worker no mesmo contêiner.** Para separá-los (M12), é preciso plano pago (`insta billing subscribe pro`). Aí entram um compute `worker` com `--port 0` e o `app` com `PULSO_ROLE=api`.
- **Sem domínio próprio.** O InstaCloud não documenta domínio coringa, então cada subdomínio de clínica teria de ser anexado à parte (`insta domain attach`). Hoje o Pulso roda sem `PULSO_ROOT_DOMAIN`, e o site de cada clínica abre em `/c/<slug>` no próprio endereço do app.
- **Backups.** Não há política de backup do InstaCloud documentada aqui. O item 2.7 do go/no-go segue pendente.
