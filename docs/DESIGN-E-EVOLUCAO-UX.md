# Design System Atual & Evolução de UI/UX

O visual do Pulso evoluiu em três fases bem definidas até chegar ao padrão atual do Painel Admin (**Bento Grid + Sidebar Escura**), mantendo a Landing Page no estilo **Clinical** editorial de alta conversão.

---

## 1. Evolução das 3 Fases

1. **Fase 1 — Base Editorial (`M00`–`M22`):**
   - Construída sobre `DESIGN.md` e `tokens.css`, com tema claro mineral (`#f6f7f9`) e tema escuro grafite (`#111215`), fontes locais (`Plus Jakarta Sans` + `IBM Plex Mono`) e foco em utilidade clínica.
2. **Fase 2 — Refinamento Impeccable (`675877a` → `a489fda`):**
   - Instalação da skill **Impeccable** (`pbakaus/impeccable`) e aplicação dos playbooks `Operate`, `Distill` e `Craft Floor`.
   - Eliminação de **18 variáveis CSS indefinidas** que quebravam bordas e botões, remoção de ghost cards (sombra pesada + borda simultânea), números de KPI em `Plus Jakarta Sans` com `tabular-nums`, e padronização de botões/abas segmentadas.
3. **Fase 3 — Redesign Bento + Sidebar Escura (`48fd14a` → `55d1516`):**
   - Inspirado nas referências visuais (**Flux + Medix + Automatic Payment**):
     - **Sidebar escura fixa (`#141519`):** logo em verde-lima, item ativo em **pílula branca cheia**, badges contadores em **verde-lima (`#D8F852`)** e card destaque **DATASUS 11/2026** no rodapé.
     - **Topbar limpa:** seletor de clínica com avatar, busca rápida em pílula (`Ctrl K`) e botões circulares brancos (Modo TV, Site, Tema e Sair).
     - **Canvas & Bento Grid:** fundo cinza-gelo (`#EAEDF2`), cartões brancos leves (`border-radius: 22px`), ícones em círculos pastéis e **card escuro de assinatura (`#181A20`)** com gráfico SVG de barras arredondadas em verde-lima + hatch diagonal nos dias sem movimento.

---

## 2. Arquivos de Estilo e Responsabilidades

| Arquivo | Papel |
| --- | --- |
| `src/styles/tokens.css` | Tokens centrais de cor (claro/escuro), tipografia, raios, espaçamentos e `z-index`. |
| `src/styles/clinical.css` | Estilos exclusivos da Landing Page pública (`/`, `/c/:slug`) e drawer de agendamento. |
| `src/styles/admin.css` | Shell administrativo, sidebar, topbar, Bento Grid do Raio-X e grade horária da Agenda. |
| `src/styles/crm-radar-tv.css` | Kanban 6 colunas, Ficha 360°, Radar de Recuperação e placar do Modo TV. |
| `src/styles/modules-polish.css` | Camada unificada de polimento Bento, abas em pílula, proteção de contraste de cards escuros (`.panel-action`, `.kpi-card.is-hero`) e regras `@media print` para impressão A4 limpa. |

---

## 3. Regras de Ouro Mantidas

- **Zero overflow horizontal** em desktop (`1440px`) e mobile.
- **Algarismos alinhados (`tabular-nums`)** em todos os valores `R$`, horários, contadores e tabelas SUS.
- **Impressão A4 limpa (`@media print`):** oculta automaticamente sidebar, topbar e controles `.no-print` ao imprimir Receita, Atestado, Guia, Recibo Pix ou Dossiê Técnico SUS.
- **Acessibilidade e Movimento:** foco visível em controles interativos e respeito a `prefers-reduced-motion`.

