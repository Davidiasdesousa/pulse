# Pulso — Sprint Noturno (01:46 → 06:00)

## M00 — Fundação e Arquitetura (01:51)
- Repositórios de referência clonados: `zapflow`, `garimpo`, `pega-oferta`, `central`, `pagecraft`, `cara-propria`.
- Produto definido com método Hormozi: **Pulso** (Site Clínico + Agendamento com Sinal Pix + Portal do Paciente + Agenda Blindada + Modo TV por Voz + CRM Kanban + Prontuário + Radar de Recuperação + Financeiro Pix + Estúdio do Site + Modo Agência).
- Ativos reais WebP + fonte Jakarta copiados de `garimpo/public/modelos/clinica/` para `public/clinica/`.
- `DESIGN.md` (cara-propria + ZapFlow + Clinical), `PRODUCT-HORMOZI.md` e `ROADMAP.json` (22 ciclos de 10 min) criados.

## M01 — Banco SQLite Multi-Clínica + Seed Realista + Pix EMVCo + Gerador ICS (02:10)
- Criado `server/db.mjs` com `node:sqlite` (WAL, foreign keys, 14 tabelas multi-clínica, índices e hash `scrypt`).
- Criado `server/pix.mjs` com normalização de chaves (CPF, CNPJ, e-mail, telefone, aleatória), BR Code padrão BACEN EMVCo, CRC16-CCITT, verificação de payload e geração de QR Code (PNG Data URL e SVG).
- Criado `server/ics.mjs` (RFC 5545 com dobra de linha 75 octetos e alarmes de 24h e 2h).
- Criado `server/seed.mjs` com 2 clínicas completas (`Dra. Helena Vilar` e `Instituto OdontoPrime`), 5 profissionais, 11 serviços com sinal Pix e ciclo de retorno, 20 pacientes nas 6 etapas do CRM, 29 consultas (hoje, amanhã, 14 dias e base de retornos vencidos), 4 prontuários, 4 propostas e 19 transações.
- Verificado com `node --check`, bateria de asserções em memória (32 payloads Pix com CRC16 válido, ICS e auth) e seed real em `data/pulso.sqlite`.

## Upgrade de Escopo (02:17) — Motor DATASUS SIA/SUS & Prefeituras
- Pacotes reais BDSIA202611a.exe (6 competências: 202606..202611) e BDSIA202610b.exe copiados para data/datasus/.
- M05 dedicado ao Motor DATASUS (FTP + extrator 7z seguro + parser DBF + Diff mensal + Anti-Glosa + Simulador de Prefeituras) e M15 dedicado à tela /admin/sus, além de autocomplete oficial CID-10/SIGTAP no Prontuário 360° (M13).

## M02 — Servidor Express 5 + Auth Seguro + API Publica de Agendamento e Disponibilidade (02:29)
- Criado `server/webhooks.mjs` com assinatura HMAC-SHA256, timeout de 5s e registro em `webhook_logs`.
- Criado `server/auth.mjs` com sessao SQLite em cookie `HttpOnly` + `SameSite=Lax`, rate limit por IP/e-mail, login real (`scrypt`), setup inicial (`/api/auth/setup`), `/api/auth/demo-login` e autenticacao de chave API (`pls_...`).
- Criado `server/routes-public.mjs` com calculo real de horarios livres sem conflito (`GET /api/public/clinic/:slug/slots`), agendamento atomico com criacao/atualizacao de paciente + Pix EMVCo + tokens unicos + webhook (`POST /api/public/clinic/:slug/book`), confirmacao/reagendamento/cancelamento (`/api/public/confirm/:token`), pre-triagem (`/api/public/triage/:token`), proposta online com aceite (`/api/public/proposal/:token`), download `.ics` e painel TV LGPD (`/api/public/tv/:slug`).
- Criado `server/index.mjs` (Express 5, porta 4320, headers de seguranca, CORS restrito, estaticos `/clinica` e `dist/` + fallback SPA).
- Verificado com `node --check` nos 8 arquivos `.mjs`, suite HTTP ponta a ponta (78 slots livres, bloqueio 409 em duplo agendamento, 429 no rate limit, 3 webhooks entregues com HMAC, Pix CRC16, ICS e TV) e boot real na porta 4320.

## M03 — API Admin: Raio-X Hormozi, Agenda Blindada, CRM Kanban, Ficha 360 e Prontuario (02:51)
- Adicionada migracao idempotente em `server/db.mjs` para incluir `cid_code`, `cid_label`, `sigtap_code`, `sigtap_label` e `prescription_json` em `clinical_notes`.
- Criado `server/routes-admin.mjs` e montado em `/api/admin` via `server/index.mjs` (protegido por `createRequireAuth` e multi-clinica via `resolveActiveClinic`):
  - `GET /api/admin/context` e `GET /api/admin/overview` (caixa garantido, dinheiro em risco em 3 fontes, no-show evitado, serie real 14 dias, funil 6 etapas, fila de acao imediata com link WhatsApp e resumo de alertas DATASUS/SIGTAP).
  - Agenda Blindada CRUD (`/api/admin/appointments` + `status`, `checkin`, `call-tv`, `confirm-deposit`) com deteccao de conflito `409`, encaixe `allowOverlap`, bloqueios, geracao de Pix EMVCo e disparo de webhooks.
  - CRM Pacientes (`/api/admin/patients`, `stage` com historico Kanban, Ficha 360 completa, evolucoes clinicas SOAP/receita/atestado com CID-10 e SIGTAP, e propostas online `/p/:token` com Pix EMVCo e compartilhamento WhatsApp).
- Verificado com `node --check` em todos os 9 modulos de `server/` e bateria HTTP ponta a ponta com 26 assercoes 100% verdes (incluindo integracao real com `GET /api/public/proposal/:token` e migracao em `data/pulso.sqlite`).

## M04 — Radar de Recuperação, Financeiro Pix, Estúdio do Site, Modo Agência, Webhooks e API v1 (2026-12-03T03:15:00-03:00)
- **Entregáveis implementados:**
  - `server/routes-growth.mjs` montado em `/api/admin` e `/api/v1` via `server/index.mjs`.
  - **Radar de Recuperação Hormozi:** `GET /api/admin/recovery` (3 filas acionáveis: anti-no-show 48h/24h, orçamentos parados >3d e retornos vencidos com scripts WhatsApp prontos), `POST /api/admin/recovery/actions` e `PATCH /api/admin/recovery/actions/:id` contabilizando R$ salvo.
  - **Financeiro Pix & Repasses:** `GET /api/admin/finance/summary` (recebido, sinais pendentes, a receber, despesas, saldo líquido e repasse real por comissão de profissional), CRUD de transações, `POST /api/admin/finance/pix-charge` (EMVCo BACEN + QR Code + WhatsApp) e `POST /api/admin/finance/transactions/:id/pay` com baixa 1-clique sincronizando sinal na agenda e estágio no CRM.
  - **Estúdio do Site:** `GET/PUT /api/admin/studio/clinic`, endpoints de horários, depoimentos e FAQs, catálogo automático de fotos em `public/clinica/` e CRUD completo de serviços e profissionais (com arquivamento seguro quando há histórico de agenda).
  - **Modo Agência, API Keys & Webhooks:** listagem multi-clínica com métricas, `POST /api/admin/agency/clinics/clone` (clonador instantâneo de clínica-demo com equipe, serviços, agenda/proposta/TV vivos e link WhatsApp de pitch), CRUD de chaves `pls_live_...` (hash SHA-256), CRUD + disparo real assinado `HMAC-SHA256` em `POST /api/admin/webhooks/:id/test` e histórico de logs.
  - **API Pública v1 (`/api/v1/*`):** autenticada por chave `pls_...` com escopos `read`/`write` para `clinic`, `patients`, `appointments` (conflito 409 + Pix), `confirm`, `recovery`, `finance/summary` e `pix/charge`.
- **Verificações:** `node --check` aprovado nos 10 módulos de `server/`; bateria HTTP ponta a ponta com **45/45 asserções verdes** (incluindo entrega HTTP real e verificação de assinatura HMAC-SHA256 de webhook e CRC16 EMVCo); boot real validado na porta `4320` com o banco `data/pulso.sqlite`.

## M05 — Motor DATASUS / SIA-SUS, Diff Mensal, Validador Anti-Glosa e Simulador de Prefeituras (2026-12-03T03:35:00-03:00)
- **Entregáveis implementados:**
  - `server/datasus.mjs`: cliente FTP nativo (RFC 959 PASV) para `ftp://arpoador.datasus.gov.br/siasus/sia/` com fallback local em `data/datasus/`, fatiamento seguro do payload 7z (`37 7a bc af 27 1c` no offset `136192`) sem executar o `.exe` + extração via `tar.exe`, e parser DBF nativo sem dependências externas.
  - **Banco dedicado `data/sus.sqlite` pré-indexado (`BDSIA202611a.exe`, 7,0s):** 6 competências reais (`202606` a `202611`), `33.153` registros em `sus_procedimentos` (`5.572` em `202611`), `19.577` em `sus_pa_regras`, `15.615` em `sus_cids` (`14.274` códigos únicos vigentes), `2.813` CBOs (`S_CDN` tabela 50), `46` rubricas, `1.171.018` em `sus_pacbo`, `489.944` em `sus_pacid`, `26.090` em `sus_papa` e `5.722` em `sus_municipios` (`5.603` municípios válidos nas 27 UFs após filtrar linhas de controle do DBF).
  - `server/routes-sus.mjs` montado em `/api/admin/sus` via `server/index.mjs`: `GET /status`, `GET /packages` (local + FTP real), `POST /sync` (1-clique idempotente), `GET /diff` (novos, revogados, altas/quedas com % e R$, mudanças de regras), `GET /search` (SIGTAP/CID-10/CBO), `GET /procedures/:codigo` (histórico 6 meses + CBOs/CIDs/secundários), `POST /validate` (Validador Anti-Glosa BPA/APAC), `POST /simulate` (Simulador de Edital de Prefeitura com cenários 1x/1,5x/2x/custom + Dossiê A4) e `GET /municipios` (IBGE + Teto PAB + agregação por UF).
- **Verificações:** `node --check` aprovado nos 12 módulos de `server/`; bateria HTTP ponta a ponta na porta `4320` com **31/31 asserções verdes** (incluindo listagem FTP oficial real com 232 pacotes, `susSummary` vivo no `/api/admin/overview`, 7 cenários reais no Validador Anti-Glosa, Diff `202610->202611` e `202606->202611`, e Simulador de Prefeitura em São Paulo `355030`).

## M06 — Design System CSS (ZapFlow + Clinical + cara-propria) + Shell Admin + Auth (2026-12-03T03:51:00-03:00)
- **Entregáveis implementados:**
  - src/styles/tokens.css, src/styles/admin.css e src/styles/clinical.css: 100% em variáveis CSS (zero hex solto fora de 	okens.css), tema claro editorial + tema escuro carvão/verde-lima (data-theme="dark"), 3 paletas curadas do modelo Clinical (zul, erde, grafite), modo TV, escala tipográfica 1,25, grade de 12 colunas, alvos de toque >= 44px e @media (prefers-reduced-motion: reduce).
  - src/lib/api.ts e src/lib/router.ts: cliente HTTP TypeScript strict cobrindo todas as rotas (Auth, Público, Admin Core, Growth/Financeiro/Estúdio/Agência/Webhooks e DATASUS/SIA-SUS) com header automático X-Clinic-Id e roteamento SPA (/, /c/:slug, /confirmar/:token, /triagem/:token, /p/:token, /tv/:slug, /admin/*).
  - src/components/PulsoLogo.tsx, src/components/AuthGate.tsx e src/components/AdminShell.tsx: marca SVG própria, acesso com setup inicial/login/demo-login 1-clique, sidebar expandida + mini-rail (com aba **Radar SUS & Prefeituras** e badges vivos), seletor de clínica, paleta Ctrl+K, toggle claro/escuro e drawer mobile.
  - src/main.tsx e src/App.tsx: integração de @fontsource-variable/plus-jakarta-sans e @fontsource/ibm-plex-mono, estado global de sessão/clínica/tema e bootstrap conectado às APIs reais.
- **Verificações:** 
pm run typecheck (	sc --noEmit) aprovado com 0 erros; 
pm run build (ite build) concluído em 2,15s; cara-propria/scripts/varredura.mjs com **0 erros** (apenas os 2 ackdrop-filter autorizados pelo DESIGN.md); smoke test real do Express servindo dist/ na porta 4320 com **6/6 rotas HTTP 200**.
## M07 — Landing Page Pública de Alta Conversão (2026-12-03T04:08:30-03:00)
- **Entregáveis implementados:**
  - `src/pages/ClinicLandingPage.tsx` integrado em `src/App.tsx` para `/` e `/c/:slug`, usando exclusivamente as fotos reais em `/clinica/*.webp`, fonte Plus Jakarta Sans e ícones `lucide-react`.
  - Todos os capítulos fiéis ao Clinical do Garimpo com copy Alex Hormozi orientada à dor real: nav flutuante em pílula com CTA Agendar agora, hero assimétrico com próximo horário livre real da API, prova social do Google e 2 badges flutuantes, faixa contínua, seção escura de especialidades com duração/preço/sinal Pix abatido e botão Agendar por serviço, seção Quem vai receber você + grade do corpo clínico real, passo-a-passo em escada diagonal, mosaico fotográfico de 5 imagens, avaliações reais no Google, FAQ interativo acessível (`<details>`/`<summary>`), rodapé de conversão e barra fixa mobile.
  - Suporte completo às 3 paletas curadas (`Azul Clínico`, `Verde Botânico`, `Grafite Editorial`) via `data-palette`, query `?paleta=` e seletor discreto no rodapé + alternador de unidades (`/c/:slug`) + drawer acessível de horários livres ao vivo conectado a `/api/public/clinic/:slug/slots`.
  - Tipagem pública refinada em `src/lib/api.ts` e estilos complementares 100% em variáveis CSS em `src/styles/clinical.css`.
- **Verificações:** `npm run typecheck` (`0` erros), `npm run build` (`2,20s`), `cara-propria/scripts/varredura.mjs` com **0 erros** (apenas os 2 `backdrop-filter` previstos no `DESIGN.md`) e smoke test HTTP real na porta `4320` validando `/`, `/c/instituto-odontoprime`, imagens `/clinica/*.webp`, `/api/public/clinic` (6 serviços, 3 profissionais, 61 horários livres em 5 dias) e troca de paleta.

## M08 — Widget de Agendamento Direto no Site + Pix Anti-Falta + Download ICS (2026-12-03T04:20:00-03:00)
- **Entregáveis implementados:**
  - `src/components/BookingDrawer.tsx`: gaveta acessível (`role="dialog"`, trava de rolagem, tecla `Escape`, alvos de toque >= 44px) integrada a todos os CTAs da barra superior, hero, cards de procedimentos, corpo clínico (com pré-seleção de especialista), rodapé e barra mobile de `src/pages/ClinicLandingPage.tsx`.
  - **Fluxo real em 4 passos:** (1) Procedimento com preço, duração, sinal Pix abatido e busca quando >5 itens → (2) Especialista ("Qualquer especialista disponível" para encaixe rápido ou profissional específico com foto/CRM/sala) → (3) Dia e Horário real consultando `/api/public/clinic/:slug/slots` (janela de 10 dias com avanço até 30 dias, agrupado em Manhã/Tarde/Noite e recarga automática em conflito HTTP 409) → (4) Dados com máscaras BR de WhatsApp e CPF, e-mail, queixa principal e captura automática de UTMs.
  - **Tela pós-agendamento completa:** QR Code Pix EMVCo real (`qrDataUrl`), botão de copiar Pix Copia e Cola com confirmação visual, download real de `.ics` (`/api/public/appointment/:token/ics`), atalho direto para Pré-Triagem Digital (`/triagem/:token`), portal de Confirmação/Reagendamento 1-clique (`/confirmar/:token`) com botão para copiar link e botão pronto do WhatsApp.
  - Tipagem `PublicBookInput` / `PublicBookResponse` alinhada ao contrato real do servidor em `src/lib/api.ts` e estilos 100% em variáveis CSS em `src/styles/clinical.css`.
- **Verificações:** `npm run typecheck` (`0` erros), `npm run build` (`2,25s`), `cara-propria/scripts/varredura.mjs` com **0 erros** (apenas os 2 `backdrop-filter` previstos no `DESIGN.md`) e smoke test ponta a ponta em banco SQLite temporário validando 10 dias / 121 slots livres, reserva HTTP 201 com QR Pix EMVCo (`R$ 90,00`), download `.ics` RFC 5545 (`1.208` bytes) e proteção HTTP 409 em conflito de horário.

## M09 — Portal Público do Paciente: Confirmação 1-Clique, Pré-Triagem Digital e Proposta Hormozi (2026-12-03T04:42:00-03:00)
- **Entregáveis implementados:**
  - `src/pages/ConfirmPage.tsx` (`/confirmar/:token`): passaporte da consulta com data/hora, profissional, endereço/Google Maps, confirmação de presença em 1 clique, reagendamento self-service consultando `/api/public/clinic/:slug/slots` (janelas de 10 dias, agrupado Manhã/Tarde/Noite e recarga automática em conflito HTTP 409), cancelamento opcional, cartão lateral de Sinal Pix EMVCo com QR Code + Copia e Cola + botão "Já paguei o Pix" (`declare_pix`), link direto para pré-triagem, download `.ics` e WhatsApp.
  - `src/pages/TriagePage.tsx` (`/triagem/:token`): ficha mobile-first de pré-atendimento/anamnese em 3 seções com barra de progresso ao vivo, queixa principal, chips de duração, escala de dor clicável 0–10, atalhos rápidos de alergias/medicações, tipo sanguíneo, condições pré-existentes, gestante/fumante, CPF com máscara, data de nascimento, consentimento LGPD e resumo editável após envio salvo direto no prontuário.
  - `src/pages/ProposalPage.tsx` (`/p/:token`): proposta interativa de plano de tratamento no formato Value Stack Hormozi (lista itemizada de entregáveis com valores e economia em R$/%, bloco de garantia clínica, responsável técnico, card escuro único de ação com aceite que libera imediatamente o QR Code Pix de entrada + Copia e Cola e formulário de dúvida salvo no CRM com continuação no WhatsApp).
  - Tipagem estrita das 6 rotas públicas do portal em `src/lib/api.ts`, estilos 100% em variáveis CSS em `src/styles/clinical.css` (herdando as 3 paletas curadas via `data-palette`) e roteamento ativo em `src/App.tsx`.
- **Verificações:** `npm run typecheck` (`0` erros), `npm run build` (`2,27s`), `cara-propria/scripts/varredura.mjs` com **0 erros** (apenas os 2 `backdrop-filter` previstos no `DESIGN.md`) e smoke test ponta a ponta em SQLite temporário (removido ao final) validando fallback SPA das 3 rotas, confirmação, aviso Pix, reagendamento real, persistência da pré-triagem e aceite de proposta com geração real de QR Pix (`R$ 350,00`).

## M10 — Admin Tela 1: Raio-X de Sangria & Pulso do Dia (2026-12-03T05:01:00-03:00)
- **Entregáveis implementados:**
  - `src/pages/AdminDashboard.tsx` conectado à rota `/admin` em `src/App.tsx` com a moldura padrão editorial e estrutura dominante exclusiva do Raio-X Hormozi:
    - **Termômetro Duplo (7/5):** bloco cheio único na cor `--acao` para **Caixa Garantido Hoje** (`R$ 2.190,00` de `R$ 3.290,00` na demo) + barra de cobertura + métricas inline de 30 dias/futuros, sinais Pix e no-show evitado vs. painel claro de **Dinheiro em Risco Agora** (`R$ 7.200,00`) com quebra proporcional clicável (horários sem confirmação/Pix, orçamentos parados e retornos vencidos) e total recuperado no Radar.
    - **Banner Compacto de Inteligência DATASUS/SIGTAP:** exibe a competência vigente (`10/2026 -> 11/2026`), `5.572` procedimentos ativos, `2` revogados (alerta de glosa), `+31` novos, `20` reajustes de valor, maior variação recente e link direto para `/admin/sus`.
    - **Gráfico SVG Puro Responsivo (7d / 14d / 30d):** barras emparelhadas de Receita Confirmada vs. No-Show Evitado pelo Pix + marcadores de falta, faixa de inspeção interativa (mouse/toque/teclado) e totais do período.
    - **Calculadora Interativa de Sangria (Hormozi):** controles de faltas/mês, ticket médio (pré-carregado da clínica) e % de redução com sinal Pix calculando sangria mensal/anual, economia anual em R$ e horas produtivas recuperadas.
    - **Fila de Ação Imediata + Agenda de Hoje & Funil CRM:** filtros por categoria e ações 1-clique reais (`confirmDeposit`, `setAppointmentStatus`, `callTvAppointment` e WhatsApp), com recarga imediata do Raio-X.
  - Alinhamento estrito da interface `OverviewResponse` em `src/lib/api.ts`, enriquecimento de `series14d` (`confirmedCents`, `noShowAvoidedCents`, `noShowLostCents`) e `municipiosCount` em `server/routes-admin.mjs`, e estilos 100% em tokens CSS (claro/escuro, alvos >= 44px) em `src/styles/admin.css`.
- **Verificações:** `node --check server/routes-admin.mjs`, `npm run typecheck` (`0` erros), `npm run build` (`2,64s`), `cara-propria/scripts/varredura.mjs` com **0 erros** (apenas os 2 avisos documentados de `backdrop-filter` em `clinical.css`), e smoke test ponta a ponta em SQLite temporário (removido ao final) validando `/admin`, login demo, `overview` em 14d e 30d, resumo real do `sus.sqlite` e baixa 1-clique de sinal Pix.

## M11 — Admin Tela 2: Agenda Blindada + Sala de Espera + Encaixes (2026-12-03T08:23:03.710Z)
- **Entregues:**
  - `src/pages/AdminAgenda.tsx` conectado à rota `/admin/agenda` em `src/App.tsx`:
    - **Estrutura dominante:** Grade Horária **Dia** (colunas por profissional das 07:00 às 20:00 com linha do horário atual, carga e % blindado por Pix, e clique direto em qualquer slot livre para encaixar) e **Semana** (Seg–Sáb com contagem de atendimentos, risco por dia e drill-down para o dia), mais lista cronológica mobile sem overflow horizontal.
    - **Faixa de Sala de Espera ao vivo:** ordena Chamados na TV, Na recepção (com tempo desde o check-in), Em consulta e próximos de hoje com transições 1-clique (`Chegou` → `Chamar na TV` → `Em Consulta` → `Concluído` / `Faltou` / `Baixar Pix`), alerta de alergias da triagem e atalho para o Modo TV (`/tv/:slug`).
    - **Gavetas operacionais:** Novo Encaixe / Agendamento manual (paciente existente ou cadastro rápido, auto-preenchimento por serviço, sinal Pix com QR Code imediato e oferta 1-clique de `allowOverlap` em conflito `409`), Bloqueio de Horário com presets (Almoço, Reunião, Ausência) e Detalhes do Horário com reagendamento inline (`PATCH /appointments/:id`), links `/confirmar` e `/triagem`, e remoção de bloqueios.
  - Tipagem estrita de `AppointmentItem`/`AppointmentsListResponse` e alinhamento de `callTvAppointment` (`roomName`) em `src/lib/api.ts`, além dos estilos 100% em tokens CSS (`ag-*`) em `src/styles/admin.css`.
- **Verificações:** `npm run typecheck` (`0` erros), `npm run build` (`2,67s`), `cara-propria/scripts/varredura.mjs` com **0 erros** (apenas os 2 avisos documentados de `backdrop-filter` em `clinical.css`), e smoke test E2E em SQLite temporário (removido ao final) validando `/admin/agenda`, login demo, encaixe com QR Pix, conflito `409` + `allowOverlap`, fluxo `checkin -> call-tv (Consultório 02) -> in_progress -> confirm-deposit -> completed`, e criação/exclusão de bloqueio.

## 2026-12-03T22:07:51.777Z — Conclusão M12–M22 (Sprint Finalizado)
- Implementadas todas as telas restantes: Modo TV por Voz (`/tv/:slug`), CRM Kanban + Ficha 360° + Prontuário SOAP com autocomplete CID-10/SIGTAP + Impressão A4, Radar de Recuperação Hormozi, Radar SUS & Prefeituras (Diff, Anti-Glosa, Simulador A4, 5.722 municípios), Financeiro & Gerador Pix EMVCo, Estúdio Split-Screen do Site, Modo Agência + API v1 + Webhooks HMAC + Pedágio + Onboarding.
- Bundle splitting via `React.lazy` + `Suspense` em todos os módulos.
- Verificações: `npm run typecheck` (0 erros), `npm run build` (OK), `npm test` (10/10 passando), `varredura.mjs` (0 erros), auditoria no navegador em 1440px e 390px + screenshots reais salvos em `docs/`.
- Empacotamento open-source completo (`README.md`, `Dockerfile`, `.dockerignore`, `instalar.sh`, `instalar.ps1`, `LICENSE`).
