# Revisão de segurança: OWASP ASVS 4.0.3, nível 2 (M10-T5)

**Escopo:** o branch inteiro. É a `saas/m10` em `04ee21e` (trilhas A e B integradas, com as correções da revisão de segurança da M8) mais a `saas/m10x` (M10-T1, T5, T6 e T7).

**Fora do escopo desta rodada:**
- A revisão dedicada das áreas da `saas/m10y` (chave por clínica com HKDF, `tenant.export`, offboarding e purge), que não é repetida aqui. Depois da integração (`saas/m10` em `28ef433`), essas áreas entraram neste checklist com evidência, na seção "Complemento M10y". Os achados daquela revisão aparecem lá como **em correção**.
- A infraestrutura (Coolify, Traefik, Postgres gerenciado e backups), que fica para a M9a/M9b. Os itens que dependem dela estão marcados como **infra**.

**Método:**
1. Leitura do código pelos pontos de controle: autenticação, sessão, acesso, validação, criptografia, erros e logs, dados, comunicação, configuração, arquivos e API.
2. As suítes automáticas como evidência:
   - `test/isolation.test.mjs`: 193/193 rotas de `/api/admin` e `/api/v1`.
   - `test/isolation-fronteiras.test.mjs`: 56 rotas de fronteira (plataforma, tokens, host, webhooks e o link da exportação).
   - Testes de corrida (D20).
3. `npm audit --omit=dev --audit-level=high`, que deu 0 vulnerabilidades e agora roda no CI.

A evidência vem como `arquivo:linha` no estado deste commit.

**Legenda:**
- **Atende:** implementado, com evidência.
- **Parcial:** atende em parte. O que falta está na coluna de evidência e no plano.
- **Não atende.**
- **n.a.:** não se aplica a este sistema.

A severidade dos achados vai de Alta a Baixa e aparece na seção **Achados**.

## Resumo dos achados

| # | Achado | Severidade | Situação |
|---|---|---|---|
| A1 | Token do paciente (confirmação, triagem, proposta com Pix, ICS) de uma clínica abria **e gravava** no host de outra clínica | Alta (isolamento) | **Corrigido** `bbbd57b` (M10-T1) |
| A2 | `/midia/<B>/img_*` servido no host da clínica A | Média | **Corrigido** `3b039b0` (M10-T1) |
| A3 | Em produção atrás do Traefik (que não é loopback), o `trust proxy` padrão deixava `req.secure` falso: cookie de sessão sem `Secure` nem `__Host-` e sem HSTS. Além disso, `req.ip` virava o IP do proxy, e todos os limitadores por IP passavam a ser um balde só: 30 senhas erradas de qualquer pessoa travariam o login de todos | **Alta** (V3.4, V14.1, V2.2) | **Corrigido** `025ba11`: o boot SaaS em produção com https exige `PULSO_TRUST_PROXY` |
| A4 | O tratador global de erros não registrava o 5xx, e em produção devolvia `err.code` (código do driver do Postgres) | Média (V7.1, V7.4) | **Corrigido** `0e861dc` |
| A5 | Rotas públicas por token e o agendamento público (`/clinic/:slug/book`) sem limite de tentativas por IP | Média (V11.1.4) | **Corrigido** `d038e0f` (P1, pedido do controlador): `server/limite-publico.mjs`. Ver "Avaliação" |
| A6 | Membros da clínica sem segundo fator. O TOTP é obrigatório só para a equipe da plataforma | Média (V2.2, V4.3.1) | **Corrigido** na frente SEG (`saas/up-seg`, porte do projeto original): TOTP para toda a equipe (`server/auth-seguranca.mjs`, `server/totp-equipe.mjs`), exigível pela clínica para quem vê prontuário (`require_2fa_clinical`). Obrigatório para o dono por padrão fica por decisão (P2) |
| A7 | Senha mínima de 10 caracteres (o ASVS pede 12) e sem checagem contra senhas vazadas | Baixa (V2.1.1, V2.1.7) | Pendente (P3) |
| A8 | Sem aviso por e-mail quando a senha ou o e-mail mudam | Baixa (V2.2.3, V2.5.5) | Pendente (P3) |
| A9 | Sessão com 8 h de ociosidade e 7 dias de duração máxima. Para dado de saúde (AAL2), o ideal é menos | Baixa (V3.3.2) | **Mitigado** na frente SEG: bloqueio da tela por inatividade por clínica (padrão 15 min, `clinics.clinical_idle_timeout_min`) e Alt+L; a sessão bloqueada (`sessions.locked_at`) recebe 423 em todo dado até a senha (e o código, com 2FA). A ociosidade da sessão no servidor segue configurável (`PULSO_SESSION_IDLE_HOURS`/`PULSO_SESSION_MAX_DAYS`, P4) |
| A10 | Segredo do webhook de saída (`webhooks.secret`) guardado em claro no banco | Baixa (V6.4) | Pendente (P5). Entra no cofre por clínica (M10-T2) ou fica como está, por decisão |
| A11 | Logs em texto (`console`), não em JSON como diz a D19 | Baixa (V7.1) | Pendente (P6), na M9a |
| A12 | Sem antivírus nos anexos e exames enviados | Baixa (V12.4.2) | Aceito: só PDF, PNG e JPEG com assinatura conferida, servidos em sandbox (P7) |
| A13 | O link assinado da exportação de uma clínica baixava o pacote no host (subdomínio ou domínio próprio) de outra clínica. Só quem já tem o link consegue isso, mas o host de B entregava dado de A | Baixa (isolamento) | **Corrigido** `91ab5d2`; a suíte das fronteiras cobre a rota (passada 4f) |
| Y1..Y4 | Achados da revisão dedicada da M10y (ver Complemento M10y) | Da revisão M10y | **Em correção** na `saas/m10y` |

**Avaliação do A5 (pedido do controlador):**
- Os tokens têm de 80 a 96 bits aleatórios (`makeToken` com `crypto.randomBytes` em `server/db.mjs:7`; prefixos `cnf_`/`trg_`/`cfm_`/`prop_` mais 10 a 14 bytes). Mesmo a 1000 tentativas por segundo, achar um token válido levaria muito mais tempo que a vida do sistema.
- A suíte das fronteiras (passada 3c) confere que variações, curingas e lixo dão 404.
- No host de outra clínica, o token responde igual a um inexistente (A1), então não há oráculo entre clínicas.
- Por isso o risco de enumeração é baixo e o achado é **Médio**: falta o controle anti-automação do V11.1.4, não há quebra de confidencialidade.
- O agendamento público é o ponto mais sensível. Um robô pode encher a agenda de uma clínica e criar pacientes falsos. Não sai WhatsApp do servidor no agendamento: o paciente recebe só um link `wa.me`.
- **Correção (P1, feita):** `server/limite-publico.mjs`, no limitador do Postgres (M3-T5), com a chave em `req.ip`, que é confiável com `PULSO_TRUST_PROXY` (A3). Os limites são:
  - leitura por token (confirmação, triagem, proposta, ICS): **60 por minuto por IP**;
  - catálogo, sem token (landing da clínica, horários livres, site, lista de clínicas, painel da TV): **300 por minuto por IP**, com contador próprio (revisão M11, público menor 5; a TV consulta a cada 3 s);
  - escrita (confirmar, cancelar, remarcar, triagem, aceitar proposta, agendar): **10 por minuto por IP**, somando todas as clínicas;
  - agendamento público: teto de **30 agendamentos aceitos por hora por clínica**. Só conta o que criou consulta (o pedido recusado devolve a vaga), e o teto de uma clínica não pesa na outra.

  Acima do limite, a resposta é 429 `RATE_LIMITED` com `Retry-After`. Os valores mudam por `PULSO_PUBLICO_LEITURAS_POR_MIN`, `PULSO_PUBLICO_CATALOGO_POR_MIN`, `PULSO_PUBLICO_ESCRITAS_POR_MIN` e `PULSO_PUBLICO_AGENDAMENTOS_POR_HORA`. Ligação nas rotas: `server/routes-public.mjs:577`, `:584`, `:902`, `:1000`, `:1194`, `:1245`, `:1343`, `:1478`, `:1627`. Teste: `test/limite-publico.test.mjs` (429 com `Retry-After`, IPs separados, leitura e escrita com contadores separados, vaga devolvida, clínica B fora do teto de A).

## V1: Arquitetura

| ID | Requisito | Status | Evidência |
|---|---|---|---|
| 1.1.2 | Modelagem de ameaças | Parcial | Spec §7 e decisões D12, D13, D16 e D20 (`docs/superpowers/specs/2026-12-05-pulso-saas-design.md`). Sem documento de ameaças formal |
| 1.2.1 | Conta do SO com o mínimo de privilégio | Atende | `Dockerfile` (imagem final `USER node`, `/app/data` com dono `node`) |
| 1.4.1 | Controle de acesso em ponto confiável (servidor) | Atende | `server/auth.mjs:766` (`requireAuth`), `server/auth.mjs:561` (`activeClinic`), `server/auth.mjs:502` (`roleGuard`), `server/platform/auth.mjs:83` (`requirePlatformAdmin`) |
| 1.4.4 | Mecanismo único de controle de acesso | Atende | `/api/admin` passa sempre por `requireAuth` + `activeClinic` (`server/index.mjs`, montagem das rotas `/api/admin`); `/api/v1` pela chave (`server/auth.mjs:728`) |
| 1.5.1 | Requisitos de validação de entrada definidos | Parcial | Validação por rota, sem esquema central (JSON Schema). Ver V13.2.2 |
| 1.6.1 | Política de gestão de chaves | Parcial | Chave mestra em arquivo `0600` (`server/secrets.mjs:41`); chave por clínica por HKDF e recifragem (M10-T2, ver Complemento M10y) |
| 1.7.1 | Formato e destino comuns de log | Parcial | `audit_log` (`server/security.mjs`, `audit`) e `platform_audit` (`server/platform/audit.mjs:12`); log de processo em texto (A11). A trilha da clínica é encadeada por hash (frente SEG, ver 7.3.3) |
| 1.8.1 | Dados sensíveis identificados e classificados | Atende | Anexo I do DPA (`docs/saas/legal/dpa-operador.md`) e o redator clínico (`server/fila.mjs:140`, `CLINICAL_KEYS`) |
| 1.9.1 | Comunicação cifrada entre componentes | Infra | TLS no Traefik; Postgres e Evolution na rede interna do Coolify (M9a) |
| 1.11.2 | Fluxos de negócio sem condição de corrida | Atende | D20: `server/data/locks.mjs:15` e `:27`, testes `*-race.test.mjs` |
| 1.12.2 | Arquivo enviado pelo usuário servido de forma segura | Atende | `server/fila.mjs:49-56` (sandbox, `nosniff`, `no-store`), `server/midia.mjs` (`/midia` só `img_*` de `site/`) |
| 1.14.1 | Segregação de componentes por nível de confiança | Atende | API e worker separados (`PULSO_ROLE`, D7/D15); superadmin em rotas e tabela próprias (D12) |

## V2: Autenticação

| ID | Requisito | Status | Evidência |
|---|---|---|---|
| 2.1.1 | Senha com pelo menos 12 caracteres | **Não atende** (A7) | Mínimo de 10 em `server/auth.mjs:51` e `server/auth-conta.mjs:12` |
| 2.1.2 | Aceita até 64 caracteres ou mais | Atende | Até 256 (`server/auth.mjs` em `/setup` e `/password`, `server/auth-conta.mjs:192`) |
| 2.1.3 | Não trunca a senha | Atende | O cadastro recusa mais de 256; o login corta em 256 (`server/auth.mjs:1078`), mais que qualquer senha aceita |
| 2.1.4 | Qualquer caractere Unicode | Atende | `String(password)` sem filtro |
| 2.1.5, 2.1.6 | Troca de senha pede a atual e a nova | Atende | `server/auth.mjs:1192` (`/password`) |
| 2.1.7 | Checagem contra senhas vazadas | **Não atende** (A7) | Sem lista |
| 2.1.9, 2.1.10 | Sem regra de composição e sem troca periódica | Atende | Só o tamanho |
| 2.2.1 | Anti-automação no login | Atende | Limite por IP e por conta no Postgres (`server/auth.mjs:920-921`, `:1075-1095`), 429 com `Retry-After`; cadastro com captcha e limite (`server/auth-conta.mjs:135`), forgot por IP, e-mail e teto global (`:136-139`), MFA da plataforma (`server/platform/auth.mjs:112`). Depende de `PULSO_TRUST_PROXY` em produção (A3) |
| 2.2.3 | Aviso depois de mudar credencial | **Não atende** (A8) | — |
| 2.3.1 | Senha inicial gerada e temporária | Parcial | A equipe é cadastrada pelo dono com uma senha que ele define (`server/fila.mjs:1168`); não há troca obrigatória no primeiro acesso |
| 2.4.1, 2.4.2, 2.4.4 | Hash de senha resistente, com sal | Atende | scrypt N=2^17, r=8, p=1, sal aleatório, formato versionado com rehash (`server/db.mjs:15-33`, `:64-75`); comparação em tempo constante |
| 2.5.1, 2.5.6 | Recuperação por token de uso único, com prazo | Atende | `server/auth-conta.mjs:74-115` (hash do token, `used_at`, `expires_at`, consumo na tx); o reset derruba as sessões (`server/auth-conta.mjs:344`) |
| 2.5.2, 2.5.3 | Sem dica de senha e sem revelar a senha atual | Atende | — |
| 2.5.4 | Sem conta padrão | Atende (corrigido na M11-REV) | Setup exige `PULSO_SETUP_TOKEN`; demo desligado em produção (`server/security.mjs:22`). A revisão M11 achou a chave de API demo (`key_demo_01`, valor público no repositório, leitura e escrita) ativa no SaaS com o demo desligado: o seed só cria a chave com o demo ligado, no SaaS não cria as clínicas de exemplo sem `PULSO_DEMO=1` (nem repopula banco com conta), e o `hardenInstallation` desativa a chave demo com o demo desligado (`test/demo-saas.test.mjs`) |
| 2.5.5 | Aviso ao mudar o fator | **Não atende** (A8) | — |
| 2.5.7 | Perda do TOTP: recuperação com o mesmo nível | Atende | Plataforma: código de ativação emitido pelo dono da plataforma (`server/platform/auth.mjs`, `emitirCodigoAtivacao`). Equipe da clínica (frente SEG): 8 códigos de recuperação de uso único (50 bits, guardados só como HMAC com subchave do cofre, `server/totp-equipe.mjs`); sem eles, a gestão desliga o 2FA de quem é só daquela clínica e conta (`POST /api/admin/acessos/:userId/desligar-2fa`, mesmas regras da troca de senha, derruba as sessões). O link de redefinição de senha não entra sozinho em conta com 2FA (`server/auth-conta.mjs`, `/reset`) |
| 2.7.x | Fator fora de banda (SMS e afins) | n.a. | — |
| 2.8.1, 2.8.3 | TOTP com prazo e algoritmo aprovado | Atende | RFC 6238, janela de 1 passo (`server/platform/totp.mjs:88`); o da equipe reaproveita o mesmo módulo, emissor `Bio Leitura` |
| 2.8.4 | Código usado só uma vez | Atende | `totp_last_step` só sobe (`server/platform/auth.mjs`, `aceitarCodigo`; equipe: `server/totp-equipe.mjs`, `conferirSegundoFator`, UPDATE condicional); código de recuperação sai da lista com compare-and-swap. Teste: `test/seg-conta.test.mjs` |
| 2.8.7 | Segredo do TOTP protegido | Atende | `totp_secret_enc` cifrado (`server/platform/auth.mjs:204-237`). Equipe: cofre v2 com a subchave e o AAD presos ao id do usuário (o cifrado de uma pessoa não serve na linha de outra), recifrado na rotação da chave mestra (`server/jobs/handlers/secrets-reencrypt.mjs`, `SEGREDOS_DE_USUARIO`) |
| 2.9.x | Dispositivo criptográfico | n.a. | — |
| 2.10.1, 2.10.2 | Sem credencial padrão entre serviços | Atende | `ASAAS_API_KEY`, `PULSO_EVOLUTION_*` e SMTP vêm do ambiente; sem valor padrão |
| 2.10.4 | Segredo fora do código | Atende | `.env.example` só com comentários; chave mestra em arquivo fora do repositório |

## V3: Sessão

| ID | Requisito | Status | Evidência |
|---|---|---|---|
| 3.1.1 | Token de sessão fora da URL | Atende | Cookie; a chave da API só pelo cabeçalho (`server/auth.mjs:728-729`; teste e2e "chave na URL não vale") |
| 3.2.1 | Token novo a cada login | Atende | `createSession` (`server/auth.mjs:612`) |
| 3.2.2 | Pelo menos 64 bits de entropia | Atende | `makeToken(32)` = 256 bits (`server/auth.mjs:615`); guardado como hash |
| 3.2.3 | Guardado no navegador de forma segura | Atende | Cookie `HttpOnly` (`server/auth.mjs:221-232`) |
| 3.3.1 | Logout invalida no servidor | Atende | `server/auth.mjs:1231` (apaga a linha da sessão) |
| 3.3.2 | Reautenticação periódica | Parcial (A9, mitigado) | Ociosidade de 8 h e máximo de 7 dias (`server/security.mjs`, `getSessionPolicy`), checados em `getSessionUser`. Frente SEG: bloqueio da tela por inatividade (política da clínica, 0 ou 5 a 120 min, padrão 15) e Alt+L; com `sessions.locked_at`, `requireAuth` responde 423 `SESSION_LOCKED` e o desbloqueio pede a senha (e o código, com 2FA), no limitador da conta (`server/auth-seguranca.mjs`) |
| 3.3.3 | Encerrar as outras sessões depois de trocar a senha | Atende | `server/auth.mjs:1226`; o reset apaga todas (`server/auth-conta.mjs:344`) |
| 3.3.4 | Usuário vê e encerra sessões | Parcial | "Sair de todos" (`server/auth.mjs:1254`); sem lista de sessões |
| 3.4.1 | Cookie `Secure` | Atende (com A3) | `server/auth.mjs:232` com `req.secure`; o boot exige `PULSO_TRUST_PROXY` (`server/contas.mjs`, `validarConfigSaas`) |
| 3.4.2 | `HttpOnly` | Atende | `server/auth.mjs:225` |
| 3.4.3 | `SameSite` | Atende | `Strict` (`server/auth.mjs:227`) |
| 3.4.4 | Prefixo `__Host-` | Atende (corrigido na M11-REV) | `server/auth.mjs` (`lerCookieSessao`, `setSessionCookie`, revisão M8); suporte `server/platform/impersonacao.mjs` (`lerCookieSuporte`). A revisão M11 achou o nome antigo (`pulso_session`, `pulso_suporte`) ainda aceito em HTTPS, o que anulava o prefixo (um subdomínio irmão grava o nome antigo com `Domain=<raiz>`). Agora, em HTTPS e sempre que a raiz está configurada com a URL pública em https, só o `__Host-` vale; o nome antigo fica só para HTTP de dev (`server/security.mjs`, `soCookieHost`; `test/cookie-host.test.mjs`) |
| 3.4.5 | Path do cookie | Atende | `Path=/`, sem `Domain` (o subdomínio de clínica não lê nem grava) |
| 3.5.2 | Segredo estático de API: escopo e revogação | Atende | Chave da API com hash, escopos `read`/`write`, desativar e apagar (`server/routes-growth.mjs:2689-2769`); limite de chave errada (`server/auth.mjs:788`) |
| 3.5.3 | Token sem estado (JWT) | n.a. | Sessão com estado no Postgres (D8) |
| 3.7.1 | Reautenticação antes de operação sensível | Parcial | A troca de senha pede a atual; apagar clínica, gerar chave da API e ações do superadmin dependem da sessão (o superadmin, do 2FA da sessão, `server/platform/auth.mjs:83-100`) |

## V4: Controle de acesso

| ID | Requisito | Status | Evidência |
|---|---|---|---|
| 4.1.1 | Regras aplicadas no servidor | Atende | Ver 1.4.1 |
| 4.1.2 | Atributos de acesso não manipuláveis pelo usuário | Atende | A clínica do `X-Clinic-Id`/`clinicId` só vale se o usuário é membro (`server/auth.mjs:561`); o suporte fica preso à clínica da impersonação (`server/auth.mjs`, ramo `req.impersonation` do `activeClinic`) |
| 4.1.3 | Menor privilégio | Atende | Papéis e acessos por membro (`roleGuard`, `server/auth.mjs:502`); recepção sem prontuário e redator clínico (`server/fila.mjs:140`); superadmin sem dado clínico (Q17); admin `support` sem ação de dono (`server/platform/routes.mjs`, `soDono`). Frente SEG: escopo do profissional (`clinics.professional_scope = 'own'`) restringe lista, ficha, agenda e evolução à carteira dele (`server/escopo-profissional.mjs`; teste `test/seg-auditoria-escopo.test.mjs`) |
| 4.1.5 | Falha fechada | Atende | Direitos da conta com erro dão 503 (`server/billing/site-publico.mjs:23-34`, `server/billing/direitos-jobs.mjs`); limite de plano dentro da tx |
| 4.2.1 | IDOR e isolamento entre clínicas | Atende | `test/isolation.test.mjs` (193/193) e `test/isolation-fronteiras.test.mjs` (56: 43 exercitadas + 13 na allowlist com motivo). RLS adiado (M10-T6) |
| 4.2.2 | CSRF | Atende | `server/security.mjs:223-247` (Origin exata do host classificado, M8-T7) e `SameSite=Strict` |
| 4.3.1 | Interface administrativa com MFA | Atende (A6; obrigatório para o dono por decisão) | Superadmin com TOTP obrigatório (`server/platform/auth.mjs:83-100`). Equipe da clínica (frente SEG): TOTP no login (`server/auth.mjs`, `/login` com `totpCode`), opcional por pessoa e exigível pela clínica (`require_2fa_clinical`: quem vê prontuário sem 2FA recebe 403 `TOTP_REQUIRED_BY_POLICY`, `negacaoPolitica2fa`). Só quem já tem o 2FA liga a exigência |
| 4.3.2 | Sem listagem de diretório | Atende | `express.static` sem índice; `/midia` só por regex (`server/midia.mjs`) |
| 4.3.3 | Elevação com controle extra | Atende | Impersonação: motivo, 30 min, auditoria e acesso visível ao dono (`server/platform/impersonacao.mjs:12`, `:33-75`) |

## V5: Validação, sanitização e codificação

| ID | Requisito | Status | Evidência |
|---|---|---|---|
| 5.1.1 | Poluição de parâmetros HTTP | Atende | Leitura com `String(...)` e `slice` nas rotas; arrays explícitos onde aceitos |
| 5.1.2 | Atribuição em massa | Atende | Campos copiados um a um nos `INSERT`/`UPDATE` (ex.: `server/platform/routes.mjs`, `acao`; `server/routes-growth.mjs`) |
| 5.1.3, 5.1.4 | Validação positiva e de dado estruturado | Parcial | Validação manual por rota (datas, enums, regex de plano/slug/domínio: `server/hosts.mjs`, `server/dominios.mjs`); sem esquema central |
| 5.1.5 | Redirecionamento só para destino permitido | Atende | `server/host-gate.mjs:85` (só origens da configuração ou `<slug>.<raiz>`) |
| 5.2.1 | HTML de usuário | Atende | React escapa por padrão; o único `dangerouslySetInnerHTML` usa um mapa constante de ícones (`src/components/ClinicStat.tsx:15`) |
| 5.2.4 | Sem `eval`/código dinâmico | Atende | Nenhum `eval`/`new Function` em `server/` e `src/` |
| 5.2.6 | SSRF | Atende | `server/net-guard.mjs` (DNS checado na conexão, IP privado bloqueado, redirecionamento rechecado): webhooks (`server/webhooks.mjs:3`), URL de IA da clínica em produção (`server/ai.mjs:523-525`), desafio HTTP de domínio (`server/dominios.mjs:22`) |
| 5.2.7 | SVG e scripts em upload | Atende | Só PDF, PNG e JPEG (`server/fila.mjs:29-34`) |
| 5.3.3 | XSS no contexto de saída | Atende | React + CSP com script só `self` (mais `wasm-unsafe-eval`, sem `unsafe-inline`) (`server/security.mjs:143-168`) |
| 5.3.4 | Consulta parametrizada | Atende | Interface `Db` com `?` traduzido para `$n` (`server/data/pg.mjs:52`) |
| 5.3.5 | SQL dinâmico só de lista fixa | Atende | Ex.: `ORDER BY` por mapa (`server/datasus.mjs:2533`); colunas de `UPDATE` vêm de chaves internas |
| 5.3.8 | Injeção de comando do SO | Atende | Único `execFileSync` com argumentos em lista e caminho interno (`server/datasus.mjs:763`) |
| 5.3.9 | Inclusão de arquivo e caminho | Atende | Chave de storage montada e saneada (`server/storage/common.mjs:76-82`); `/midia` por regex |
| 5.5.1, 5.5.3 | Desserialização segura | Atende | Só `JSON.parse` (sem XML nem objetos serializados) |

## V6: Criptografia armazenada

| ID | Requisito | Status | Evidência |
|---|---|---|---|
| 6.1.1, 6.1.3 | Dado regulado (saúde) cifrado em repouso | Infra/Parcial | Segredos de integração com AES-256-GCM (`server/secrets.mjs:94-112`); o prontuário fica em claro no banco, e a proteção em repouso depende do disco e do backup cifrados (M9a). os segredos de clínica usam a chave dela (Complemento M10y) |
| 6.2.1 | Falha segura | Atende | GCM com tag; erro ao decifrar não devolve texto (`server/secrets.mjs:103-112`, `server/secrets.mjs:153-170`) |
| 6.2.2, 6.2.5 | Algoritmos aprovados e sem modo inseguro | Atende | AES-256-GCM, scrypt, SHA-256 e HMAC-SHA256 do `node:crypto` |
| 6.2.6 | IV/nonce único | Atende | IV aleatório de 96 bits por cifragem (`server/secrets.mjs:95`) |
| 6.3.1 | Aleatório de segurança com CSPRNG | Atende | `crypto.randomBytes` (`server/db.mjs:3-9`); `Math.random` só no intervalo entre envios (`server/whatsapp.mjs:109`) |
| 6.4.1, 6.4.2 | Gestão e isolamento de chaves | Parcial (A10) | Chave mestra em arquivo `0600` (`server/secrets.mjs:22-56`); chave por clínica (Complemento M10y); segredo do webhook de saída em claro |

## V7: Erros e logs

| ID | Requisito | Status | Evidência |
|---|---|---|---|
| 7.1.1, 7.1.2 | Sem credencial nem dado sensível no log | Atende | Auditoria com usuário, ação, status e IP (`server/security.mjs:121`); o login falho registra o e-mail, não a senha (`server/auth.mjs:1117`); o `/system` não lê payload de job |
| 7.1.3 | Eventos de segurança registrados | Atende | `auth.login_failed`/`auth.login_locked` (`server/auth.mjs:1088`, `:1117`), `support.read` (`:974`), `platform_audit` em toda ação da plataforma (`server/platform/audit.mjs:12`) |
| 7.1.4 | Evento com contexto para investigar | Atende | Quem, o quê, quando e IP na auditoria |
| 7.2.1, 7.2.2 | Decisões de autenticação e acesso registradas | Parcial | Login e suporte, sim; negações 403 do `activeClinic` só aparecem via `audit_log` das escritas |
| 7.3.1 | Injeção de log | Atende | Caminho do Express sem quebra de linha; mensagens cortadas |
| 7.3.3, 7.3.4 | Proteção e sincronismo de log | Parcial | Frente SEG: trilha da clínica encadeada por SHA-256 (`audit_log.seq`, `prev_hash`, `entry_hash`; cadeia por clínica com a trava `audit-seq`, `server/auditoria-cadeia.mjs`), UPDATE recusado por gatilho no banco e conferência pela gestão (`GET /api/admin/audit-logs/verify`). Quem tem acesso de escrita ao banco ainda pode apagar o fim da cadeia; cópia externa e sincronismo de hora ficam na M9a |
| 7.4.1 | Mensagem genérica com id para o suporte | Atende (com A4) | `server/index.mjs:398-418`: em produção, 5xx sai como "Erro interno no servidor." e `INTERNAL_ERROR`, e o detalhe vai para o log |
| 7.4.2, 7.4.3 | Tratamento de exceções e último recurso | Atende | Tratador global (`server/index.mjs:398`); jobs com retentativa e fila de falhas (`server/jobs/boss.mjs`) |

## V8: Proteção de dados

| ID | Requisito | Status | Evidência |
|---|---|---|---|
| 8.1.1, 8.2.1 | Sem cache de dado sensível | Atende | `Cache-Control: no-store` em `/api/` (`server/security.mjs:172-173`); arquivo de paciente `private, no-store` (`server/fila.mjs:54`) |
| 8.1.4 | Detecção de volume anormal | Parcial | Limitadores (V2.2.1 e as rotas públicas do paciente, `server/limite-publico.mjs`); sem alerta (P6) |
| 8.1.5, 8.1.6 | Backup e proteção do backup | Infra | Backup horário do Coolify (D14), M9a; retenção nos textos legais |
| 8.2.2 | Nada sensível no armazenamento do navegador | Atende | `localStorage` só com preferências e o id da clínica ativa (`src/lib/api.ts`, `src/App.tsx`) |
| 8.3.1 | Dado sensível fora da URL | Parcial | Sessão e chave da API fora da URL; os links do paciente levam o token no caminho, por desenho (`Referrer-Policy: strict-origin-when-cross-origin`, `server/security.mjs:164`) |
| 8.3.2 | Titular exporta e remove os próprios dados | Atende | Exportação e arquivamento por paciente (e2e "LGPD"); exportação total da clínica (M10-T3, Complemento M10y) |
| 8.3.3 | Linguagem clara sobre o tratamento | Atende | `docs/saas/legal/` e `/legal/*.html` (M10-T7) |
| 8.3.4 | Dado sensível identificado | Atende | DPA, Anexo I |
| 8.3.5 | Acesso a dado sensível auditado | Atende | `audit_log` das rotas da clínica; suporte auditado e visível ao dono |
| 8.3.8 | Retenção e exclusão | Atende (achados em correção) | Política nos textos legais (Q7, Q16); offboarding e purge (M10-T4, Complemento M10y) |

## V9: Comunicação

| ID | Requisito | Status | Evidência |
|---|---|---|---|
| 9.1.1 | TLS em tudo | Infra/Atende | TLS no Traefik (D14/D15); HSTS com `req.secure` (`server/security.mjs`, `hstsDoPedido`), garantido pelo `PULSO_TRUST_PROXY` (A3) |
| 9.1.2, 9.1.3 | Cifras e versões fortes | Infra | Traefik (M9a) |
| 9.2.1 | Saída com TLS confiável | Parcial | Asaas, Meta e provedores de IA em https; o webhook de saída aceita a URL que a clínica cadastrar (http permitido; o SSRF é bloqueado pelo `net-guard`) |
| 9.2.2 | Conexão ao banco e serviços internos cifrada | Infra | Rede interna do Coolify (M9a) |

## V10: Código malicioso

| ID | Requisito | Status | Evidência |
|---|---|---|---|
| 10.2.x | Sem função oculta, porta dos fundos nem bomba-relógio | Atende | Revisão por tarefa e de branch; sem `eval` |
| 10.3.2 | Dependências verificadas | Atende | `package-lock.json` e `npm audit --omit=dev --audit-level=high` no CI (`.github/workflows/ci.yml`), 0 vulnerabilidades |

## V11: Lógica de negócio

| ID | Requisito | Status | Evidência |
|---|---|---|---|
| 11.1.1 | Passos na ordem | Atende | Máquinas de estado (consulta, contrato, cobrança: `server/billing/estado.mjs`) |
| 11.1.2, 11.1.5 | Limites de negócio | Atende | Limites do plano dentro da tx (`server/billing/limites.mjs:93`, `server/fila.mjs:875-883`) |
| 11.1.4 | Anti-automação nas funções expostas | Atende | Login, cadastro, forgot, MFA e chave da API (V2.2.1). Rotas por token e agendamento público: limite por IP e teto por clínica (`server/limite-publico.mjs`, A5) |
| 11.1.6 | Corrida (TOCTOU) | Atende | D20: travas (`server/data/locks.mjs`) e testes de corrida |
| 11.1.7, 11.1.8 | Monitorar e alertar abuso | Parcial | `/system` do superadmin (filas, falhas); sem alerta automático |

## V12: Arquivos e recursos

| ID | Requisito | Status | Evidência |
|---|---|---|---|
| 12.1.1 | Tamanho máximo | Atende | 8 MB por arquivo (`server/fila.mjs:34`); corpo JSON 12/8/2 MB por área (`server/index.mjs:224-226`); webhook gerenciado com 40 MB só com token válido |
| 12.1.3 | Cota por usuário ou clínica | Atende | `storage_mb` do plano (`server/fila.mjs:875-883`) |
| 12.2.1 | Conteúdo confere com o tipo | Atende | Assinatura do arquivo (`server/fila.mjs:37-43`) |
| 12.3.1, 12.3.2 | Nome do usuário não vira caminho | Atende | Chave gerada pelo servidor (`server/storage/common.mjs:76-82`) |
| 12.3.4 | Download refletido | Atende | `Content-Disposition` com nome codificado (`server/fila.mjs:51`) |
| 12.4.1 | Fora da raiz web | Atende | Bucket privado e download pela API com checagem de acesso (D9) |
| 12.4.2 | Antivírus | **Não atende** (A12) | Aceito, com mitigação |
| 12.5.1, 12.5.2 | Só extensões permitidas e nunca executar | Atende | `/midia` só `img_*.jpg|png|webp` de `site/` (`server/midia.mjs`); CSP `sandbox` e `nosniff` (`server/fila.mjs:49-56`) |
| 12.6.1 | Lista de destinos de saída | Atende | Ver 5.2.6 |

## V13: API

| ID | Requisito | Status | Evidência |
|---|---|---|---|
| 13.1.1 | Mesma codificação | Atende | JSON UTF-8 |
| 13.1.3 | URL da API sem segredo | Atende | Chave só no cabeçalho (3.1.1) |
| 13.1.4 | Autorização na URI e no recurso | Atende | V4 e as suítes de isolamento |
| 13.2.1 | Métodos HTTP corretos | Atende | Rotas por método; 404 para o resto (`server/index.mjs`, `/api` final) |
| 13.2.2 | Validação de esquema JSON | Parcial | Manual por rota (5.1.3) |
| 13.2.3 | CSRF nas APIs com cookie | Atende | 4.2.2 |
| 13.2.5 | `Content-Type` conferido | Atende | `express.json` só lê `application/json`; corpo inválido dá 400 `INVALID_JSON` |

## V14: Configuração

| ID | Requisito | Status | Evidência |
|---|---|---|---|
| 14.1.1 | Build e deploy automatizados | Atende | CI (`.github/workflows/ci.yml`), imagem multi-estágio (`Dockerfile`) |
| 14.1.3 | Configuração endurecida | Atende (com A3) | `validarConfigSaas` (`server/contas.mjs`) e `validarConfigHosts` (`server/hosts.mjs`) falham no boot com configuração insegura |
| 14.2.1 | Componentes atualizados | Atende | `npm audit` no CI |
| 14.2.2 | Recursos desnecessários removidos | Atende | Demo desligado em produção (`server/security.mjs:22-27`); Baileys fora do SaaS (M5-T5); `/api/public/clinics` 404 no SaaS |
| 14.2.5 | SBOM | Não atende | Baixa; `package-lock.json` como inventário |
| 14.3.2 | Sem modo de depuração em produção | Atende | Mensagem genérica com `NODE_ENV=production` (`server/index.mjs:398-418`) |
| 14.3.3 | Cabeçalho sem versão | Atende | `x-powered-by` desligado (`server/index.mjs:204`) |
| 14.4.1 | `Content-Type` com charset | Atende | Express/`res.json`; textos `text/plain; charset=utf-8` |
| 14.4.3 | CSP | Atende | `server/security.mjs:143-168` (script só `self`; estilo com `unsafe-inline`, aceito) |
| 14.4.4 | `nosniff` | Atende | `server/security.mjs:162` |
| 14.4.5 | HSTS | Atende (com A3) | `server/security.mjs` (`hstsDoPedido`): `includeSubDomains` só nos hosts da plataforma (raiz, app, `<slug>.<raiz>`); no domínio próprio da clínica, só `max-age` (revisão M11, `test/hsts-por-host.test.mjs`) |
| 14.4.6 | `Referrer-Policy` | Atende | `server/security.mjs:164` |
| 14.4.7 | Proteção contra framing | Atende | `frame-ancestors 'self'` e `X-Frame-Options: SAMEORIGIN` (`server/security.mjs:163`) |
| 14.5.2 | `Origin` não é prova de autenticação | Atende | Só para CSRF e CORS |
| 14.5.3 | CORS com lista | Atende | `server/security.mjs:181-200` (só `PULSO_CORS_ORIGIN`) |

## Complemento M10y: proteção de dados e arquivos

Áreas integradas com a `saas/m10y` (merge `0bd06a6`, `saas/m10` em `28ef433`).

A revisão dedicada da M10y não foi repetida. Os achados dela estão sendo corrigidos na `saas/m10y` e aparecem aqui como **em correção**. O que esta revisão acrescentou é o achado A13, sobre o host da clínica.

### V6: chave por clínica (M10-T2)

| ID | Requisito | Status | Evidência |
|---|---|---|---|
| 6.2.2 | Algoritmo aprovado | Atende | Subchave da clínica por HKDF-SHA256 (chave mestra, sal fixo, `clinic:<id>`, 32 bytes): `server/secrets.mjs:83-87`. AES-256-GCM: `server/secrets.mjs:94-112` |
| 6.2.1, 6.2.6 | Falha segura e IV único | Atende | IV de 96 bits por cifragem (`server/secrets.mjs:95`). `v2:<clínica>` vai como AAD, então trocar o id do prefixo quebra a tag (`server/secrets.mjs:137-145`). Na leitura, um v2 de outra clínica devolve vazio (`server/secrets.mjs:153-170`). Teste: `test/segredos-clinica.test.mjs:37` |
| 6.4.1 | Isolamento de chave por inquilino | Atende | Gravam com `{ clinicId }`: WhatsApp (`server/whatsapp.mjs:319`) e IA (`server/ai.mjs:423`). Leem com `{ clinicId }`: `server/whatsapp.mjs:240`, `:247`, `:288` e `server/ai.mjs:365` |
| 6.4.2 | Rotação e recifragem | Atende | `recifrarParaClinica` é idempotente e devolve `null` quando não consegue ler, para não gravar lixo (`server/secrets.mjs:176-186`). A fila `secrets.reencrypt` é exclusiva, roda em lotes com trava e só faz `UPDATE` condicional (`server/jobs/handlers/secrets-reencrypt.mjs:1-22`). O TOTP da plataforma fica no `enc1` (é da plataforma). Teste: `test/segredos-clinica.test.mjs:66`, `:80` |
| 6.4.2 | Leitura do `enc1` depois da migração | **Em correção** (revisão M10y, menor) | Flag para recusar `enc1` num segredo de clínica depois da recifragem |
| — | Segredo do webhook de saída | Pendente (A10, P5) | Continua em claro (`server/jobs/handlers/secrets-reencrypt.mjs:14`) |

### V8: exportação total (M10-T3) e offboarding (M10-T4)

| ID | Requisito | Status | Evidência |
|---|---|---|---|
| 8.3.2 | Exportação total dos dados da clínica | Atende | Pacote ZIP com JSON de cada tabela e os arquivos (`server/lgpd/exportacao.mjs:96-122`). Toda tabela com `clinic_id` entra no pacote ou fica de fora com motivo (`server/lgpd/exportacao.mjs:40`, `:76-79`). Teste: `test/exportacao.test.mjs:104` |
| 8.1.x | Só dado da clínica, sem segredos | Atende | Cada tabela é filtrada por `clinic_id` (`server/lgpd/exportacao.mjs:104`). Colunas `*_token`, `*_secret`, `*_enc` e `*_hash` saem do pacote (`server/lgpd/exportacao.mjs:32-33`, `:85-87`). Os arquivos vêm do prefixo da clínica, sem `exports/` (`server/lgpd/exportacao.mjs:122`). Teste com `MARCA_B_`: `test/exportacao.test.mjs:115` |
| 4.1.3, 8.3.5 | Quem pede a exportação | Atende | Só o dono da conta (`server/lgpd/rotas.mjs:26-34`, `:43-46`). O superadmin pede só como dono da plataforma, com motivo e auditoria; a resposta não traz o link, que vai por e-mail para o dono da conta, porque a plataforma não baixa dado clínico (Q17): `server/lgpd/rotas.mjs:63-75`. Teste: `test/exportacao.test.mjs:200` |
| 8.3.1, 3.5.x | Link de download | Atende | HMAC com subchave do cofre sobre id e validade, comparado em tempo constante (`server/lgpd/exportacao.mjs:184-192`, `server/secrets.mjs:64-74`). Validade de 72 h (`server/lgpd/exportacao.mjs:23`). O link só vale para a geração gravada do pacote (`server/lgpd/rotas.mjs:101-106`). As respostas saem com `no-store` e `no-referrer` (`server/lgpd/rotas.mjs:89-90`) |
| 4.2.1 | Link no host de outra clínica | Atende (A13, corrigido) | `server/lgpd/rotas.mjs:101-106` (`91ab5d2`). Teste: `test/isolation-fronteiras.test.mjs`, passada 4f |
| 8.3.8 | Retenção e exclusão | Atende | Fluxo: carência, depois 90 dias de leitura (Q7), depois o aviso D-7 com exportação obrigatória, depois o ensaio e, por fim, o real (`server/lgpd/purge.mjs:1-18`, `server/billing/crons.mjs:395-408`). Sem `dryRun: false` explícito, o purge roda como ensaio (`server/lgpd/purge.mjs:130-131`). O real relê a conta e aborta se ela foi reativada, se o cancelamento mudou ou se o prazo não venceu (`server/lgpd/purge.mjs:96-107`, `:136-140`). Ele marca `purge_started_at` (`server/lgpd/purge.mjs:170-172`) e, antes de apagar, exige a exportação feita depois do cancelamento (Q16). Testes: `test/offboarding.test.mjs:124`, `:138`, `:152`, `:173` |
| 8.3.8 | `PULSO_PURGE_REAL=0` | **Em correção** (revisão M10y) | Hoje só o cron respeita a flag (`server/billing/crons.mjs:408`). Um purge real que já estava na fila ainda roda |
| 8.3.8 | Aviso D-7 | **Em correção** (revisão M10y, menor) | Marcar o aviso só quando o e-mail sair de fato |
| 8.3.5, 7.1.x | Auditoria do offboarding | Atende (menor em correção) | `tenant.purge.*` em `platform_audit` (`server/lgpd/purge.mjs:138`, `:177`). **Em correção:** tirar o IP do suporte do `audit_log` exportado e restringir o `email_outbox` à clínica |

### V12: arquivos do pacote e do purge

| ID | Requisito | Status | Evidência |
|---|---|---|---|
| 12.1.1 | Tamanho máximo | **Em correção** (revisão M10y) | Hoje o único limite é o do ZIP sem ZIP64: 4 GiB e 65 535 entradas (`server/lgpd/zip.mjs:62`, `:75`, `:115`), e o pacote inteiro fica em memória (`server/lgpd/zip.mjs:1-5`). Correção: teto de 1 GiB com `EXPORT_TOO_LARGE` |
| 12.3.1 | Nome dentro do ZIP | Atende | Nome relativo, sem `..` e sem segmento vazio (`server/lgpd/zip.mjs:31-35`). Teste: `test/exportacao.test.mjs:83` |
| 12.3.4 | Download refletido | Atende | O nome do anexo é saneado (`server/lgpd/rotas.mjs:117-119`) e a resposta sai com `nosniff` |
| 12.4.1 | Pacote fora da raiz web | Atende | Storage privado em `clinics/<id>/exports/` (`server/lgpd/exportacao.mjs:271-275`), baixado só pelo link assinado, por stream |
| 12.x | Limpeza do storage no purge | Atende (menor em correção) | O purge apaga o prefixo inteiro da clínica, inclusive os pacotes (`server/lgpd/purge.mjs:109-115`; prefixo saneado em `server/storage/common.mjs:69-73`) e varre de novo no fim. **Em correção:** um ZIP órfão quando uma exportação concorre com o purge |

## Plano das pendências

| # | O quê | Quando |
|---|---|---|
| P1 | ~~Limitador `publico-ip` nas rotas por token e no agendamento público (A5)~~ | **Feito** `d038e0f` (`server/limite-publico.mjs`) |
| P2 | ~~Segundo fator (TOTP) opcional para membros da clínica~~ e obrigatório para o dono (A6) | **Feito** na frente SEG (opcional para todos e exigível pela clínica). Obrigatório para o dono por padrão: decisão de produto |
| P3 | Senha de 12 caracteres, lista de senhas vazadas e e-mail de aviso na troca de senha ou e-mail (A7, A8) | M11 |
| P4 | Padrão de ociosidade da sessão no SaaS (A9) | Decisão no go-live |
| P5 | Segredo do webhook de saída cifrado (A10) | Com a M10-T2 ou M12 |
| P6 | Logs JSON (pino) e alerta de abuso (A11, 11.1.8) | M9a |
| P7 | Antivírus nos uploads (A12) | Só se um cliente exigir |
| Infra | TLS, cifras, disco e backup cifrados, logs protegidos e hora sincronizada | M9a/M9b |
