# Módulos, Telas e Fluxos do Pulso

O Pulso divide-se em **experiência pública do paciente** (conversão e autoatendimento), **Modo TV de recepção** e **Painel Administrativo** com 9 módulos integrados.

---

## 1. Experiência Pública & Paciente

### Landing Page Clínica + Agendamento Direto (`/` e `/c/:slug`)
- **Arquivos:** `src/pages/ClinicLandingPage.tsx`, `src/components/BookingDrawer.tsx`, `src/styles/clinical.css`.
- **O que faz:** página editorial de alta conversão com 3 paletas curadas, serviços, equipe, depoimentos, FAQs e **gaveta de agendamento em 4 passos** (Serviço → Profissional → Data/Horário livre → Dados + Sinal Pix EMVCo + download `.ics`).
- **Proteção:** validação em tempo real de disponibilidade com bloqueio de conflito de horário (`HTTP 409`).
- **Print real:**

![Landing Page](./landing.png)

### Portal Self-Service do Paciente
- **Confirmação 1-Clique (`/confirmar/:token` — `src/pages/ConfirmPage.tsx`):** permite confirmar presença, solicitar reagendamento, copiar o Pix do sinal ou baixar o evento `.ics`.
- **Pré-Triagem Digital (`/triagem/:token` — `src/pages/TriagePage.tsx`):** coleta queixa principal, alergias, medicamentos e observações antes da consulta — os dados já caem na Ficha 360° do paciente.
- **Proposta de Tratamento (`/p/:token` — `src/pages/ProposalPage.tsx`):** exibe plano de tratamento, valor, condições e botão de aceite com geração de Pix.

### Modo TV por Voz (`/tv/:slug?k=código`)

A TV só mostra a fila com o código secreto da clínica no link. Quem é da recepção ou da gestão abre pelo botão **TV** do painel e o código entra sozinho no endereço.
- **Arquivo:** `src/pages/TvPanelPage.tsx`.
- **O que faz:** placar tipográfico de alto contraste legível a 5 metros na TV da recepção, mostrando o paciente chamado no momento, consultório/sala, fila dos próximos 4 atendimentos, histórico das últimas chamadas, relógio ao vivo, aviso sonoro via **Web Audio API** e leitura por voz em `pt-BR` (`speechSynthesis`).
- **Print real:**

![Modo TV](./modo-tv.png)

---

## 2. Painel Administrativo (`/admin/*`)

Protegido por `AuthGate.tsx` (login com sessão em cookie `HttpOnly` + botão **Entrar com 1 clique na Demo**) e envolvido pelo `AdminShell.tsx` (sidebar escura fixa + topbar limpa com seletor de clínica, busca rápida `Ctrl K`, atalhos de TV/Site e alternância de tema claro/escuro).

### Tela 1 — Raio-X do Dia (`/admin`)
- **Arquivo:** `src/pages/AdminDashboard.tsx`.
- **Estrutura:** Bento Grid em 2 colunas:
  - **4 KPIs principais:** Caixa Garantido Hoje, Dinheiro em Risco, Recuperações Ativas e Novos Pacientes.
  - **Card escuro de assinatura (`#181A20`):** gráfico SVG interativo de receita/movimento por dia (`7d / 14d / 30d`) com barras arredondadas em verde-lima (`#D8F852`) e hatch diagonal nos dias sem movimento.
  - **Coluna direita:** mini-calendário da semana, próximos atendimentos do dia, card da clínica com simulador de economia anual com Sinal Pix e funil comercial.
  - **Fila de Ação Imediata:** pacientes com sinal pendente ou risco de falta com ações em 1 clique (baixar Pix, chamar na TV, abrir WhatsApp).
- **Print real:**

![Raio-X Hormozi](./raiox-hormozi.png)

### Tela 2 — Agenda Blindada & Sala de Espera (`/admin/agenda`)
- **Arquivo:** `src/pages/AdminAgenda.tsx`.
- **O que faz:** grade horária **Dia** (colunas por profissional das 07h às 20h com linha de hora atual e clique direto em horários livres) e **Semana** (Seg–Sáb); faixa viva de **Sala de Espera** com transições em 1 clique (`Chegou` → `Chamar na TV` → `Em Consulta` → `Concluído` / `Faltou` / `Baixar Pix`); gavetas para **Novo Encaixe** (com opção de sobreposição controlada em conflito `409` e QR Pix), **Bloqueio de Horário** e reagendamento inline.

### Tela 3 — CRM Kanban + Ficha 360° & Prontuário (`/admin/crm`)
- **Arquivos:** `src/pages/AdminCrm.tsx`, `src/components/PatientDrawer360.tsx`.
- **O que faz:** quadro Kanban com **6 etapas sincronizadas** (drag-and-drop e soma em `R$` por coluna), filtros de busca e abertura da **Ficha 360°**:
  - Dados cadastrais e alerta real de alergias (ignorando falsos positivos como `"Nenhuma conhecida"`).
  - **Evolução SOAP** com autocomplete real de **CID-10 (15.615 códigos)** e **SIGTAP (5.572 procedimentos)**.
  - Criação de propostas `/p/:token` e **Impressão A4 limpa** (Receita, Atestado e Guia).
- **Print real:**

![CRM Kanban](./crm-kanban.png)

### Tela 4 — Radar de Recuperação Hormozi (`/admin/radar`)
- **Arquivo:** `src/pages/AdminRadar.tsx`.
- **O que faz:** 3 filas acionáveis priorizadas por valor em jogo (**Anti-No-Show 24h**, **Orçamentos Parados** e **Retornos Vencidos**), scripts de WhatsApp pré-preenchidos e editáveis (`scriptText`) com valor do sinal e link `/confirmar/...`, além de contador de `R$` efetivamente recuperado.

### Tela 5 — Radar SUS & Prefeituras (`/admin/sus`)
- **Arquivo:** `src/pages/AdminSusRadar.tsx`.
- **O que faz:** painel completo do motor DATASUS: Diff mensal (`oldCents` → `newCents`, `pctChange`, novos, revogados e mudanças de regra), sincronização FTP em 1 clique, **Validador Anti-Glosa BPA/APAC**, **Simulador de Edital de Prefeitura com Dossiê Técnico A4** e busca nos **5.722 municípios IBGE**.
- **Print real:**

![Radar SUS](./radar-sus.png)

### Tela 6 — Financeiro & Pix (`/admin/financeiro`)
- **Arquivo:** `src/pages/AdminFinance.tsx`.
- **O que faz:** resumo de Caixa Recebido vs. Pendente, extrato conciliado, repasse por profissional, baixa em 1 clique, impressão de recibo A4 e **Gerador de Cobrança Pix EMVCo + QR Code ao vivo**.
- **Print real:**

![Financeiro](./financeiro.png)

### Tela 7 — Estúdio do Site (`/admin/site`)
- **Arquivo:** `src/pages/AdminSiteStudio.tsx`.
- **O que faz:** editor split-screen `5/7` para identidade da clínica, paleta de cores, chave Pix, horários, serviços, equipe, depoimentos e FAQs com preview ao vivo em Desktop e Mobile (`390px`).

### Tela 8 — Modo Agência, Chaves API v1 & Webhooks (`/admin/agencia`)
- **Arquivo:** `src/pages/AdminAgency.tsx`.
- **O que faz:** gestão multi-clínica, **Clonador de Clínica-Demo** em segundos, gerenciamento de chaves de API (`pls_...`) com escopos de leitura/escrita e console de **Webhooks assinados com HMAC** (com botão de teste e histórico de entregas).

### Tela 9 — Pedágio (`/admin/pedagio`)
- **Arquivo:** `src/pages/AdminPedagio.tsx`.
- **O que faz:** módulo cultural de checklist e boas práticas da distribuição gratuita do projeto.

