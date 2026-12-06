<div align="center">

<img src="public/brand/logo.png" width="112" alt="Bio Leitura" />

# Bio Leitura

**Sistema de gestão para clínicas, na nuvem, por assinatura.**

</div>

O Bio Leitura junta numa aplicação o site da clínica com agendamento e sinal no Pix, a recepção com fila e caixa, o prontuário, as conversas do WhatsApp com IA, o financeiro, o CRM e os relatórios. Cada clínica tem a sua conta, o seu endereço (`<slug>.<raiz>` ou um domínio próprio) e o seu plano.

Cada pessoa da equipe vê só o que é dela: a recepção cuida de fila, agenda, conversas e caixa e **nunca vê prontuário**, a enfermagem faz a escuta, quem atende abre o prontuário e a gestão vê tudo. O suporte da plataforma também não vê dado clínico.

## Arquitetura

```
           Traefik (TLS: app.<raiz>, *.<raiz>, domínios próprios)
                         │
             ┌───────────▼───────────┐
             │ api (PULSO_ROLE=api)  │  Express 5 + SPA React, sem estado, N réplicas
             └───────────┬───────────┘
                         │ enfileira
   ┌─────────────────────▼─────────────────────┐     ┌───────────────────────────┐
   │ Postgres 17: dados do app + fila pg-boss  │◄────│ worker (PULSO_ROLE=worker) │
   └─────────────────────┬─────────────────────┘     └───┬───────────────────────┘
                         │                               │ HTTP
   ┌─────────────────────▼─────┐               ┌─────────▼──────────┐
   │ storage (local ou S3)     │               │ Evolution API v2   │ 1 instância por clínica
   └───────────────────────────┘               └────────────────────┘
```

| Peça | O que faz | Onde |
|---|---|---|
| **api** | HTTP, painel, site das clínicas e da plataforma. Só enfileira o trabalho demorado | `server/index.mjs` |
| **worker** | Consome as filas (IA, WhatsApp, webhooks, e-mail, cobrança, DATASUS, limpeza, exportação, purge, domínios, recifragem de segredos) e roda os crons | `server/worker.mjs`, `server/jobs/` |
| **migrate** | Aplica as migrações pendentes e sai (pre-deployment) | `server/migrate.mjs` |
| **Postgres 17** | Banco do app e o schema `pgboss` da fila. SQL cru com `pg`, migrações em `server/migrations/` | `server/data/` |
| **pg-boss** | Fila durável com retentativa e filas de falhas (`*.dead`) | `server/jobs/boss.mjs` |
| **storage** | Exames, anexos, fotos do site, mídia do WhatsApp e pacotes de exportação. `local` (pasta) ou `s3` (bucket privado) | `server/storage/` |
| **Evolution API** | WhatsApp gerenciado pela plataforma; a clínica só lê o QR | `server/wa/`, [runbook](docs/saas/runbooks/whatsapp.md) |
| **Asaas** | Cobrança das assinaturas, com webhook idempotente | `server/billing/`, [runbook](docs/saas/runbooks/cobranca.md) |

O papel do processo vem de `PULSO_ROLE` (`server/entry.mjs`):

| `PULSO_ROLE` | Papel |
|---|---|
| `all` (padrão) | API e worker no mesmo processo (desenvolvimento) |
| `api` | Só HTTP |
| `worker` | Só as filas e os crons |
| `migrate` | Aplica as migrações e sai |

A base DATASUS/SIGTAP (dado público de referência) fica num SQLite somente leitura (`data/sus.sqlite`), e só o worker a atualiza.

## Rodar em desenvolvimento

Precisa do Node.js 22.13 ou mais novo e do Docker.

```bash
npm ci
docker compose -f docker-compose.dev.yml up -d          # Postgres 17 na porta 5434
export DATABASE_URL=postgres://pulso:pulso@127.0.0.1:5434/pulso
npm start                                                # API + worker (PULSO_ROLE=all) em http://127.0.0.1:4320
npm run dev                                              # em outro terminal: a interface pelo Vite
```

Fora de produção o `npm start` aplica as migrações pendentes sozinho. Com `NODE_ENV=production` não: rode `npm run migrate` (ou o papel `PULSO_ROLE=migrate`) antes de subir cada versão.

Peças opcionais do compose de dev, cada uma num profile:

| Profile | Sobe | Comando |
|---|---|---|
| (nenhum) | Postgres | `docker compose -f docker-compose.dev.yml up -d` |
| `storage` | MinIO (S3 em `127.0.0.1:9010`) com os buckets `pulso` e `pulso-test` | `docker compose -f docker-compose.dev.yml --profile storage up -d` |
| `whatsapp` | Evolution API v2.3.8 (`127.0.0.1:8095`) e o Postgres dela | `docker compose -f docker-compose.dev.yml --profile whatsapp up -d` |
| `stack` | `migrate`, duas APIs, um worker e um Caddy em `http://127.0.0.1:8080` (prova de API sem estado) | `docker compose -f docker-compose.dev.yml --profile stack up -d --build` |

Para ver os domínios por clínica em dev, use `PULSO_ROOT_DOMAIN=localhost` e `PULSO_PUBLIC_URL=http://app.localhost:4320` (o navegador resolve `*.localhost`).

Para criar o primeiro superadmin (ele cadastra o TOTP no primeiro acesso a `/superadmin`):

```bash
node scripts/superadmin.mjs --email voce@dominio.com --role owner --senha 'SenhaForte!2026'
```

Use um e-mail só da plataforma: o script recusa promover quem é membro de clínica ou dono de conta. Com `--senha` num usuário que já existe, a senha é trocada e as sessões dele caem.

Para trocar a senha de um usuário do painel: `node scripts/usuario.mjs --email voce@clinica.com --senha '...' --clinica <id>`.

## Testes

Os testes exigem o Postgres de dev. Cada execução cria e apaga bancos `pulso_test_*`:

```bash
docker compose -f docker-compose.dev.yml up -d
PULSO_TEST_DATABASE_URL=postgres://pulso:pulso@127.0.0.1:5434/postgres npm test
```

Sem `PULSO_TEST_DATABASE_URL` o `npm test` para e mostra como subir o banco. O contrato do storage contra o MinIO só roda com `PULSO_TEST_S3_ENDPOINT=http://127.0.0.1:9010`.

| Comando | Uso |
|---|---|
| `npm test` | Unidade (`node --test`) e e2e, inclusive a suíte de isolamento entre clínicas |
| `npm run typecheck` | Tipos do TypeScript |
| `npm run build` | Interface de produção em `dist/` |
| `npm run migrate` | Migrações pendentes no banco de `DATABASE_URL` |
| `npm run schema:diff` | Compara o schema migrado com `scripts/schema-esperado.json` (`-- --gravar` regrava) |
| `npm run perf:smoke` | Mede as rotas principais com 3 meses de dados num banco temporário |
| `node scripts/stateless-smoke.mjs` | Duas APIs e um worker no mesmo banco: 50 requisições e 0 erros esperados |
| `node scripts/evolution-smoke.mjs` | Conversa com a Evolution de dev sem celular |

## Variáveis principais

A lista comentada fica no [`.env.example`](.env.example). As que mais importam:

| Variável | Para quê |
|---|---|
| `DATABASE_URL` | Postgres do app (obrigatória) |
| `PULSO_ROLE` | `all`, `api`, `worker` ou `migrate` |
| `NODE_ENV=production` | Sem demo, CORS fechado, migração fora do boot |
| `PULSO_SAAS=1` | Modo SaaS: cadastro aberto, WhatsApp gerenciado, sem Baileys no processo |
| `PULSO_PUBLIC_URL` | Endereço do painel (`https://app.<raiz>`), obrigatório no SaaS |
| `PULSO_ROOT_DOMAIN`, `PULSO_APP_HOST` | Domínio raiz e host do painel (o site da clínica fica em `<slug>.<raiz>`) |
| `PULSO_SECRET_KEY` | Chave mestra do cofre de segredos (64 caracteres hex). Todas as réplicas usam a mesma. Guarde fora do backup do banco. Em produção no SaaS o boot recusa subir sem ela |
| `PULSO_TRUST_PROXY` | Proxy reverso confiável: número de saltos (ex.: `1`) ou IP/CIDR separados por vírgula (ex.: `10.0.0.0/8`). Em produção no SaaS o boot recusa `true`/`false` |
| `PULSO_STORAGE`, `PULSO_STORAGE_DIR`, `PULSO_S3_*` | Onde ficam os arquivos (`local` ou `s3`); obrigatória em produção |
| `PULSO_EVOLUTION_URL`, `PULSO_EVOLUTION_API_KEY`, `PULSO_EVOLUTION_WEBHOOK_BASE` | WhatsApp gerenciado |
| `ASAAS_API_KEY`, `ASAAS_ENV`, `ASAAS_WEBHOOK_TOKEN` | Cobrança |
| `PULSO_SMTP_HOST`, `PULSO_SMTP_PORT`, `PULSO_SMTP_USER`, `PULSO_SMTP_PASS`, `PULSO_SMTP_FROM` | E-mail transacional. Sem SMTP o e-mail só fica na tabela `email_outbox` |
| `PULSO_TURNSTILE_SECRET`, `PULSO_TURNSTILE_SITE_KEY` | Captcha do cadastro |
| `PULSO_TRAEFIK_DYNAMIC_DIR` | Pasta da configuração dinâmica do Traefik (só no worker) |

Os prefixos `PULSO_*`, o nome do pacote e os cookies continuam com o nome interno do projeto (spec D21).

## Operação

- **Saúde:** `GET /api/health` (o processo responde) e `GET /api/ready` (Postgres, fila e storage; 503 se algo falhar).
- **Superadmin:** `/superadmin`, com TOTP obrigatório. A tela Sistema mostra as filas, as falhas, os e-mails e as instâncias do WhatsApp.
- **Runbooks** em [`docs/saas/runbooks/`](docs/saas/runbooks/): [WhatsApp](docs/saas/runbooks/whatsapp.md), [cobrança](docs/saas/runbooks/cobranca.md), [restauração](docs/saas/runbooks/restauracao.md), [incidente](docs/saas/runbooks/incidente.md), [rotação de chaves](docs/saas/runbooks/rotacao-de-chaves.md), [Evolution travado](docs/saas/runbooks/evolution-travado.md), [fila acumulada](docs/saas/runbooks/fila-acumulada.md), [disco cheio](docs/saas/runbooks/disco-cheio.md) e [rollback](docs/saas/runbooks/rollback.md).
- **Go-live:** [checklist go/no-go](docs/saas/go-no-go.md).

## Documentação

- [Guia de execução e retomada do SaaS](docs/saas/README.md)
- [BACKLOG](docs/saas/BACKLOG.md): andamento, decisões e log
- [DUVIDAS](docs/saas/DUVIDAS.md): perguntas adiadas e o padrão assumido
- [Spec do SaaS](docs/superpowers/specs/2026-12-05-pulso-saas-design.md)
- [Arquitetura e API](docs/ARQUITETURA-E-API.md), [módulos e telas](docs/MODULOS-E-TELAS.md), [DATASUS e SUS](docs/DATASUS-E-SUS.md) e [guia de design](DESIGN.md)

## Dados e segurança

- Dados de saúde são dados sensíveis pela LGPD. A clínica é a controladora e a plataforma é a operadora.
- Senhas com scrypt, sessão HttpOnly, CSRF, CORS fechado, webhooks que não alcançam a rede interna e o prontuário cortado no servidor para quem não pode vê-lo.
- Os segredos das clínicas (tokens do WhatsApp, chaves de IA) são cifrados com uma chave por clínica, derivada da chave mestra.
- Exportação total da clínica e exclusão com retenção ao fim da assinatura.
- Nunca publique nem inclua `data/`, dumps do banco, chaves, tokens ou sessões do WhatsApp em commits, pacotes ou prints.

## Licença e créditos

Código sob a [licença MIT](LICENSE). O Bio Leitura é um fork do [Pulso](https://github.com/matheusmongarde/pulse), de Matheus Mongarde, também sob a licença MIT.

- Modelo 3D do corpo: *Écorché*, licença [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (veja `public/anatomia`).
- Tabelas SIGTAP, CID-10 e municípios: dados públicos do DATASUS e do IBGE.
