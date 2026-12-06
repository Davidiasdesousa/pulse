# Checklist go/no-go do piloto (M11-T3)

Antes de colocar a primeira clínica (M11-T4), cada item abaixo precisa estar **OK**. Os itens marcados como "não bloqueia" podem ficar para depois, mas a decisão de seguir sem eles fica registrada no Registro de decisões do BACKLOG.

**Como usar:** na reunião de go/no-go, percorra a tabela, rode a verificação de cada item, atualize a coluna **Estado** com a data e decida. A regra é simples: **qualquer item bloqueante fora de OK = no-go**.

**Estado em 06/12/2026** (preenchido pelo agente da M11a a partir de `saas/m10` `28ef433`, das branches `saas/m10x` e `saas/m10y` e dos reports da pasta `.superpowers/sdd/2026-12-06-pulso-saas-m3-m8/`; itens 1.1 a 1.5, 4.1 e 4.8 atualizados pela integração em `saas/m10` `ca54302`, depois do merge da `saas/m10x` e da `saas/m11a`; 1.1 a 1.4 e 1.8 de novo em `saas/m10` `bc6730d`, depois das correções da M11-REV): **NO-GO.** A infraestrutura (M9a e M9b) ainda não existe, a revisão do branch inteiro não foi feita e os itens comerciais e legais dependem do Davi.

Legenda: **OK** pronto e conferido · **PARCIAL** parte feita, o que falta está na coluna · **PENDENTE** não feito.

## 1. Código e revisões

| # | Item | Como verificar | Dono | Estado (06/12/2026) |
|---|---|---|---|---|
| 1.1 | Todas as branches integradas no que vai para produção | `git log --oneline saas/m10..saas/m10x` e `saas/m10..saas/m10y` vazios; branch de release com M10x, M10y e M11a | agente (merge) e Davi (aprova) | **OK no código** (`saas/m10` `bc6730d`). A `saas/m10` tem a `saas/m10x`, a `saas/m10y` (com as correções da revisão), a `saas/m11a` e as duas branches de correção da M11-REV (`saas/m11-rev` `1cf6d0c`, `saas/m11-rev-filas` `bc6730d`): `git log --oneline saas/m10..<branch>` vazio para todas. Falta o Davi aprovar e a `saas/m10` virar a branch de release |
| 1.2 | Testes verdes duas vezes seguidas | `PULSO_TEST_DATABASE_URL=postgres://pulso:pulso@127.0.0.1:5434/postgres npm test`, duas vezes: 0 falhas, 0 todo | agente | **OK na `saas/m10`** (`saas/m10` `bc6730d`: unit 613, 608 passam, 5 pulados, 0 falham, 0 todo; e2e 43/4/0; duas rodadas seguidas) |
| 1.3 | Isolamento entre clínicas em 100% das rotas | `test/isolation.test.mjs` (`/api/admin`, `/api/v1`) e `test/isolation-fronteiras.test.mjs` (plataforma, tokens, host, chave de API, webhooks), allowlist vazia ou justificada | agente | **OK na `saas/m10`** (`saas/m10` `bc6730d`). `isolation.test.mjs`: 193/193 rotas de `/api/admin` e `/api/v1`, `foraDaCobertura` vazio. `isolation-fronteiras.test.mjs`: toda rota fora delas exercitada ou na allowlist com motivo (13 itens), nas duas rodadas |
| 1.4 | `typecheck`, `build`, `schema:diff` (banco novo) e `stateless-smoke` | `npm run typecheck`, `npm run build`, `npm run schema:diff` (0 diferenças), `node scripts/stateless-smoke.mjs` e `--processos` (exit 0) | agente | **OK na `saas/m10`** (`saas/m10` `bc6730d`, duas rodadas): `typecheck` e `build` ok, `schema:diff` 0 diferenças num banco novo (até a migração `20261206T7001`), `stateless-smoke` e `--processos` exit 0, `legal-html --check` ok |
| 1.5 | Revisão de segurança (M10-T5): ASVS L2, `npm audit` no CI, achados altos corrigidos | `docs/saas/seguranca-asvs.md` sem item alto aberto; job de `npm audit --omit=dev --audit-level=high` verde | agente | **PARCIAL.** Integrada na `saas/m10` (`925d4b9`): nenhum item alto aberto em `docs/saas/seguranca-asvs.md` (A1 corrigido, P1 feito em `d038e0f`) e `npm audit --omit=dev --audit-level=high` no CI. Seguem pendentes os médios e baixos P2..P7 (A6 segundo fator da equipe da clínica, A7, A8, A10, A11); decidir se algum bloqueia |
| 1.6 | Host próprio do superadmin (M8-T8) | testes por host: cookie do painel não abre `/api/platform` e vice-versa | agente | **PENDENTE** (adiada). Não bloqueia se o Davi aceitar o risco por escrito (XSS no painel alcançando a sessão da plataforma) |
| 1.7 | Portões dos marcos (M3-REV a M10-REV) | cada ficha `-REV` marcada no BACKLOG | agente | **PENDENTE.** Todas abertas; as tarefas foram revisadas uma a uma, mas os portões de marco não foram fechados |
| 1.8 | M11-REV: `/code-review high` e `/security-review` do branch inteiro | achados corrigidos ou aceitos no Registro de decisões | agente e Davi | **OK, com correções** (`saas/m10` `bc6730d`). Revisão do branch inteiro em quatro frentes (dados, contas, público, filas; achados em `.superpowers/sdd/2026-12-06-pulso-saas-m11-rev/`). Corrigidos em `saas/m11-rev` (20 commits: C1 usuário de outra conta, demo só com demo ligado, remoção de clínica da Agência com limpeza do WhatsApp e do storage, IA da fila exige `ia`, reativar sem assinatura vira teste, `PULSO_TRUST_PROXY` só numérico ou IP/CIDR, cookies `__Host-` em HTTPS, HSTS por host, `PULSO_SECRET_KEY` exigida em produção, agendamento público sem tocar na ficha, limitador no catálogo público, permissões do CI e `.dockerignore`) e em `saas/m11-rev-filas` (12 commits: DATASUS com teto e rota da plataforma, IA interrompida vai para a equipe, concessão do e-mail, concorrência pelo ambiente, purge limpa o `pgboss.job` e retenta o `wa.instance.del`, batimento do worker, foto pessoal em `users/<id>/`). O que ficou só registrado está no Registro de decisões do BACKLOG ("M11-REV"); o Davi confere os aceitos |

## 2. Infraestrutura (M9a e M9b)

| # | Item | Como verificar | Dono | Estado (06/12/2026) |
|---|---|---|---|---|
| 2.1 | VPS e Coolify conferidos (M9a-T1) | `docs/saas/runbooks/vps-coolify.md` com `free -h`, `df -h`, `docker ps`, versão do Coolify, ssh só com chave, ufw | Davi (acesso) e agente | **PENDENTE** |
| 2.2 | Imagem nos três papéis (M9a-T2) | `docker build` e `docker run` com `PULSO_ROLE=api`, `worker` e `migrate`; `HEALTHCHECK` | agente | **PARCIAL.** O `Dockerfile` já é multi-stage, sem root, com `scripts/healthcheck.mjs` ciente do papel e o profile `stack` do compose de dev sobe os três papéis. O `HEALTHCHECK` da API usa `/api/ready` (M11a) e o do worker confere o batimento dele em `worker_heartbeats` (revisão M11). Falta fechar a ficha com `docker build` e `docker run` nos três papéis |
| 2.3 | Recursos no Coolify e orçamento de RAM (M9a-T3) | `/api/ready` 200 em produção; `docs/saas/orcamento-ram.md` | Davi e agente | **PENDENTE** |
| 2.4 | Certificados: app, subdomínio wildcard e domínio próprio (M9a-T4) | certificado válido nos três em staging; YAML do `domains.sync` lido pelo Traefik | Davi e agente | **PENDENTE** (depende do domínio raiz, DUVIDAS Q1, e da Cloudflare, Q13) |
| 2.5 | Segredos só no Coolify (M9a-T5) | variáveis secretas no Coolify; `grep` sem segredo no repositório; `PULSO_SECRET_KEY` com cópia fora do backup | Davi | **PENDENTE** |
| 2.6 | Staging (M9a-T6) e volume do `sus.sqlite` (M9a-T7) | `staging.<raiz>` no ar; Radar SUS lendo depois de um `sus.sync` | agente | **PENDENTE** |
| 2.7 | Backup de hora em hora para o S3, 30 dias (M9b-T1) | lista de backups no bucket com um arquivo da última hora | Davi e agente | **PENDENTE** |
| 2.8 | **Restauração testada nos últimos 30 dias** | linha na tabela da seção 5 de [restauracao.md](runbooks/restauracao.md) com data de menos de 30 dias, usando um backup real de produção, e o RTO medido (≤ 4 h) | Davi | **PENDENTE.** Os comandos foram ensaiados num banco de dev em 06/12/2026 (não vale para este item) |
| 2.9 | CI/CD com deploy em staging (M9b-T2) e rollback documentado | um deploy completo em staging pelo pipeline; [rollback.md](runbooks/rollback.md) ensaiado uma vez | agente e Davi | **PARCIAL.** Runbook de rollback escrito na M11a; pipeline e ensaio pendentes |
| 2.10 | **Monitor ativo** (M9b-T3) | monitor externo em `/api/ready` e alertas de disco > 80%, RAM > 85% e fila com falhas > 0 por e-mail; um alerta disparado de propósito em staging | Davi | **PENDENTE** (padrão da DUVIDAS Q14: monitor externo gratuito, sem Sentry) |
| 2.11 | **Carga com k6 aprovada** (M9b-T4) | `deploy/k6/clinicas.js` com 50 clínicas em staging: p95 < 500 ms e 0 erros, resultado em `docs/saas/carga.md` | agente | **PENDENTE.** O script k6 não existe. A medição local da M2-T8 (`npm run perf:smoke`) mostrou a lista de pacientes com p95 de 573 ms em concorrência 10, acima da meta (M12-T7) |
| 2.12 | Deploy sem queda (M9b-T5) | deploy no meio do k6 com 0 respostas 5xx | agente | **PENDENTE** |

## 3. Operação

| # | Item | Como verificar | Dono | Estado (06/12/2026) |
|---|---|---|---|---|
| 3.1 | Runbooks | `docs/saas/runbooks/`: WhatsApp, cobrança, restauração, incidente, rotação de chaves, Evolution travada, fila acumulada, disco cheio, rollback | agente | **PARCIAL.** Escritos (M5, M7 e M11a), com as ferramentas que faltavam: rotação da chave mestra com `PULSO_SECRET_KEY_ANTERIOR`, `node scripts/evolution-webhooks.mjs --regravar` e a limpeza dos pacotes de exportação vencidos. Restauração de uma clínica só segue manual (sem ferramenta, decisão da M11a). Os trechos marcados **[a confirmar na M9]** precisam ser preenchidos com os nomes reais do Coolify |
| 3.2 | **Canal de suporte definido** | canal escolhido (e-mail, WhatsApp da plataforma ou outro), horário de atendimento e quem responde, publicado no site da plataforma e no painel | Davi | **PENDENTE** |
| 3.3 | Primeiro superadmin com TOTP | `node scripts/superadmin.mjs --email <login> --role owner` em produção e TOTP cadastrado | Davi | **PENDENTE** (depende da 2.3) |
| 3.4 | E-mail transacional em produção | `PULSO_SMTP_*` com o provedor da DUVIDAS Q4, SPF e DKIM do domínio, um e-mail de redefinição de senha recebido | Davi | **PENDENTE** |
| 3.5 | Captcha do cadastro | `PULSO_TURNSTILE_SECRET` e `PULSO_TURNSTILE_SITE_KEY` em produção (DUVIDAS Q15); um cadastro de teste | Davi | **PENDENTE** |
| 3.6 | Chave mestra no formato novo | `secrets.reencrypt` com 0 restantes e `PULSO_SECRETS_V1_RECUSAR=1` ([rotação de chaves, seção 3](runbooks/rotacao-de-chaves.md#3-formato-antigo-dos-segredos-de-clínica-enc1-para-v2)) | agente | **PENDENTE.** Não bloqueia num banco novo (nada nasce em `enc1:`). A variável já está no código (`saas/m10y`, na `saas/m11a`) e no `.env.example` |

## 4. Comercial e legal

| # | Item | Como verificar | Dono | Estado (06/12/2026) |
|---|---|---|---|---|
| 4.1 | **Textos legais aprovados por advogado** | Termos do SaaS, DPA e Política de privacidade da plataforma (M10-T7) e o aviso ao paciente revisados, `[campos]` preenchidos (razão social, CNPJ, encarregado, prazos, foro) | Davi (com advogado) | **PENDENTE.** Os modelos estão na `saas/m10` (M10-T7, `public/legal/`, `legal-html --check` ok) com o aviso de revisão e os `[campos]` a preencher (DUVIDAS Q16) |
| 4.2 | **Preços dos planos** | Superadmin > Planos: Essencial, Profissional e Agência com preço maior que 0, limites e dias de teste decididos (DUVIDAS Q6) | Davi | **PENDENTE.** Os planos estão com preço 0 ("preço a definir", não contratável) |
| 4.3 | **Asaas em produção** | conta de produção verificada; `ASAAS_ENV=production`, `ASAAS_API_KEY` `$aact_prod_...`, `ASAAS_WEBHOOK_TOKEN`; webhook cadastrado em `https://app.<raiz>/api/public/billing/asaas` com a fila ativa; NFS-e configurada no painel (DUVIDAS Q19) | Davi | **PENDENTE** |
| 4.4 | Roteiro e2e da cobrança no sandbox | os 8 passos de [cobrança, seção 2](runbooks/cobranca.md#2-roteiro-e2e-no-sandbox-manual) executados e registrados | Davi | **PENDENTE.** Nunca executado (só os testes com o Asaas falso) |
| 4.5 | **Checklist do celular do WhatsApp** | [whatsapp.md, seção 8](runbooks/whatsapp.md#8-checklist-manual-com-celular-para-o-davi) completo com um chip de teste, e as fixtures reais em `test/fixtures/evolution/` | Davi | **PENDENTE.** Sem número de teste até agora |
| 4.6 | Domínio raiz e DNS | `PULSO_ROOT_DOMAIN` definido (DUVIDAS Q1) e o DNS na Cloudflare (Q13) | Davi | **PENDENTE** |
| 4.7 | Clínicas piloto | lista das primeiras clínicas e prazo (DUVIDAS Q26), contato de cada uma | Davi | **PENDENTE** |
| 4.8 | Itens do autor original fora da UI | sem Pedágio nem links pessoais do autor original na UI; `LICENSE` e crédito ao Pulso no README (DUVIDAS Q20) | agente | **OK na `saas/m10`** (`saas/m10` `ca54302`, reconferido depois do merge da `saas/m10x`). Sem Pedágio nem links pessoais do autor original em `src/`, `public/`, `index.html`, `README.md`, `TERMOS-DE-USO.md` e `docs/saas/legal/`. `public/termos-de-uso.html` redireciona para os termos do SaaS (`/legal/termos-de-uso.html`, M10-T7), que citam a origem MIT; o README credita o Pulso e mantém a `LICENSE` |

## 5. Decisão

| Data | Decisão (GO / NO-GO) | Itens fora de OK aceitos e por quê | Quem decidiu |
|---|---|---|---|
| 06/12/2026 | NO-GO | (estado inicial do documento) | agente M11a |
