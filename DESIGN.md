---
name: Pulso
colors:
  fundo: "#edf0f5"
  superficie: "#ffffff"
  rebaixo: "#f3f5f9"
  tinta: "#0d1424"
  tinta-2: "#4c566b"
  tinta-3: "#7f889c"
  linha: "rgba(13,20,36,0.07)"
  acao: "#1f56ff"
  acao-texto: "#ffffff"
  pulso: "#ff4d63"
  ok: "#0f8a55"
  alerta: "#d45a14"
  erro: "#e02d44"
  dark-fundo: "#0a0d14"
  dark-superficie: "#11151f"
  dark-acao: "#4c7bff"
---

> **Pulso UI (dez/2026)** — a camada `src/styles/pulso-ui.css` (carregada por último) e os valores atuais de `tokens.css` substituem a direção "carvão + verde-lima" descrita abaixo nas partes antigas:
> - **Cores:** canvas frio claro, cartões brancos de canto 24px, **azul Pulso `#1f56ff`** como única cor de ação (botão primário, item ativo, cartão-herói em degradê azul), **coral `#ff4d63`** só na marca (batimento) e no que é vivo/urgente (dor alta, no-show).
> - **Tipografia:** **Manrope** (variável) em tudo, inclusive valores em R$ com `tnum`; IBM Plex Mono só para código (`--fonte-codigo`).
> - **Casca:** sem barra no topo no computador. A lateral clara e flutuante concentra clínica ativa, busca (⌘K), navegação e atalhos (TV, site, tema, sair). O cabeçalho da página é a primeira coisa da tela. No celular há uma barra fina com menu, título e busca.
> - **Prontuário:** mapa do corpo (`BodyMap.tsx`, silhueta própria, frente e costas) com marcas por região: dor 0–10, lesão, procedimento ou observação. As marcas ficam salvas em `clinical_notes.body_marks_json`.

# Design System: Pulso

Partes 1–5 definem o sistema visual oficial do **Pulso** (Painel Admin inspirado no **ZapFlow OS** + Landing Page Pública evoluída do modelo **Clinical** do **Garimpo**, seguindo integralmente a skill **cara-propria**). A Parte 6 traz as regras imutáveis para cada ciclo do sprint. A Parte 7 define a verificação obrigatória no navegador.

## 1. Atmosfera

- **Painel Admin (`/admin`):** Mesa editorial cirúrgica em papel mineral frio (`#f6f7f9`) com cartões brancos nítidos (`#ffffff`), bordas de `1px` ou sombras macias (nunca as duas pesadas juntas), ação primária em **Preto Carvão** (`#111318`) no claro e **Verde-Lima** (`#d8f852`) sobre **Carvão Grafite** (`#111215`) no escuro, com acentos pastéis suaves reservados para status e categorias.
- **Landing Page Pública (`/` e `/c/:slug`):** Claro, humano e clínico, evoluído diretamente do modelo `clinical` do `garimpo`: superfícies limpas com cor da clínica (`#1a5cff` padrão, ou paletas curadas Verde Botânico `#0f766e` e Grafite Editorial `#1f2937`), fotografia real em WebP (`/clinica/*.webp`), tipografia geométrica grande com tracking negativo e costura de ritmo entre seções.
- **Para quem:** Donos de clínicas/consultórios (médicos, dentistas, esteticistas, psicólogos) no computador da recepção e no celular entre atendimentos, pacientes agendando no celular em 360–390px, e agências/devs rodando o Modo Agência para vender sistemas completos.

Travas:
- Zero gradiente roxo-azul, zero glow neon, zero vidro fosco espalhado (backdrop-filter só na nav flutuante e barra inferior da Landing Page pública).
- Zero emoji como ícone: usar exclusivamente `lucide-react` com traço uniforme (`strokeWidth={1.75}` ou `2`).
- Zero card dentro de card. Zero hex solto fora de `tokens.css`. Zero `transition: all`.
- Zero jargão genérico ("Eleve sua clínica", "Solução completa", "Revolucionário"): toda copy fala em dor real, cadeira vazia, sinal no Pix e dinheiro recuperado.

Temas: Claro (padrão) e Escuro no Admin (`data-theme="dark"` em `<html>`, salvo em `localStorage`).

## 2. Cores e papéis

Use sempre o token CSS, nunca hex solto em componentes.

| Token | Claro | Escuro | Papel |
|---|---|---|---|
| `--fundo` | `#f6f7f9` | `#111215` | Fundo base do app |
| `--sidebar-bg` | `#f1f3f6` | `#15161a` | Barra lateral recolhível |
| `--superficie` | `#ffffff` | `#1c1e24` | Cartões, gavetas, painéis |
| `--rebaixo` | `#eef0f4` | `#242730` | Campos, filtros, áreas rebaixadas |
| `--tinta-1` | `#111318` | `#f5f6f8` | Títulos e dados principais |
| `--tinta-2` | `#525866` | `#a1a7b3` | Texto secundário |
| `--tinta-3` | `#868c98` | `#6f7685` | Metadados e legendas |
| `--linha` | `#e6e8ee` | `#2a2d37` | Divisores finos |
| `--linha-forte` | `#d5d9e2` | `#3a3f4d` | Bordas interativas |
| `--acao` | `#111318` | `#d8f852` | Botão primário e bloco cheio único da tela |
| `--acao-texto` | `#ffffff` | `#111215` | Texto sobre `--acao` |
| `--ok` / `--ok-suave` | `#059669` / `#e6f9f0` | `#4ade80` / `#162e22` | Confirmado, Pix pago, meta batida |
| `--alerta` / `--alerta-suave` | `#c2410c` / `#fff1e8` | `#fb923c` / `#332016` | Risco de no-show, orçamento parado |
| `--erro` / `--erro-suave` | `#dc2626` / `#fef2f2` | `#f87171` / `#331919` | Falta/no-show, sangria, cancelado |
| `--info` / `--info-suave` | `#2563eb` / `#ebf3ff` | `#7aa2ff` / `#1b2742` | Consulta online, triagem preenchida |

## 3. Tipografia

- **Título e Interface (`--fonte-texto`):** `'Plus Jakarta Sans Variable', 'Plus Jakarta Sans', system-ui, sans-serif` (servida localmente via `@fontsource-variable/plus-jakarta-sans` e `/clinica/jakarta.woff2`). Títulos com peso `700`/`800` e tracking `-0.03em`.
- **Números e Códigos (`--fonte-mono`):** `'IBM Plex Mono', ui-monospace, monospace` com `font-variant-numeric: tabular-nums` para valores em R$, horários, códigos Pix e contadores.
- **Escala 1,25:** Corpo `15px` (Landing Page pública `17–18px`), rótulos/sobrelinhas `12px` maiúsculas com tracking `+0.08em`, subtítulos `15px`, H2 `24px`, H1 do Admin `30–34px`, Hero da Landing Page responsivo com `clamp`.

## 4. Componentes

- **Botão:** Primário (`--acao`, altura mínima `44px`, CTA principal `48px`, raio `12px` no Admin e `999px` na Landing Page), Secundário (borda `1px solid var(--linha-forte)`), Fantasma (sem borda). Foco visível com `outline: 2px solid var(--info); outline-offset: 2px`.
- **Campo:** Altura `44px`, raio `12px`, fundo `var(--rebaixo)` com borda `1px solid var(--linha)`.
- **Card / painel:** Raio `20px`, borda `1px solid var(--linha)` sem sombra pesada (ou sombra `--sombra-card` sem borda grossa). Nunca card dentro de card.
- **Gaveta lateral (Drawer):** Substitui modais entulhados para Ficha 360° do Paciente, Prontuário, Novo Agendamento e Preview de Proposta.
- **Estado vazio:** Sempre explica o que aparece ali + botão de ação direta. Nunca "Nenhum dado encontrado".

## 5. Layout

- **Shell Admin:** `grid-template-columns: 268px 1fr` (expandida) / `84px 1fr` (mini-rail), recolhendo para gaveta mobile em `< 960px`.
- **Espaçamento:** Base `8px` (`8, 16, 24, 32, 48, 64`). `4px` só dentro de chips e botões compactos.
- **Grade:** 12 colunas com tensão (`8/4`, `7/5`, `4/8`).
- **Camadas (`z-index`):** `--z-base: 10`, `--z-topo: 20`, `--z-painel: 30`, `--z-gaveta: 40`, `--z-aviso: 50`.
- **Movimento:** Propriedades específicas (`transform`, `opacity`, `background-color`, `border-color`) entre `140ms` e `240ms`, sempre zeradas em `@media (prefers-reduced-motion: reduce)`.

## 6. Regras daqui pra frente

### 6.1 Moldura igual em toda tela do Admin
Sobrelinha curta em maiúsculas → Título grande com ponto final (`Raio-X do dia.`) → uma linha de subtítulo → controles à direita na linha do título (descem no celular).

### 6.2 Miolo diferente em cada tela (OBRIGATÓRIO)
Duas telas seguidas com a mesma forma ("4 KPIs + tabela") é reprovação. Um único bloco cheio na cor `--acao` por tela.

### 6.3 Estrutura dominante de cada tela

| Tela | Estrutura dominante | Por quê |
|---|---|---|
| Raio-X de Sangria (`/admin`) | Termômetro duplo gigante (Caixa Garantido vs. Dinheiro em Risco Agora) + Simulador de Sangria + Fila de Ação Imediata | Mostra em 5 segundos quanto entra hoje e onde a clínica está sangrando dinheiro |
| Agenda Blindada (`/admin/agenda`) | Grade horária semanal/diária interativa + faixa de Sala de Espera com botão Chamar na TV | A recepcionista decide encaixe, confirmação e chamada olhando horários, não tabelas |
| CRM Kanban (`/admin/crm`) | Quadro Kanban de 6 colunas comerciais com soma de receita em jogo por etapa + Gaveta Ficha 360° | Permite enxergar exatamente onde os orçamentos travam e puxar o paciente sem perder contexto |
| Radar de Recuperação (`/admin/radar`) | 3 filas priorizadas por R$ recuperável com roteiro WhatsApp pronto e disparador 1-clique | Transforma dados parados em dinheiro no bolso em menos de 2 minutos por dia |
| Financeiro & Pix (`/admin/financeiro`) | Extrato de conciliação em duas colunas (8/4) + Gerador Pix EMVCo ao vivo à direita | Separa caixa real de previsão e permite cobrar na hora sem trocar de aba |
| Estúdio do Site (`/admin/site`) | Split-screen 5/7: controles à esquerda e preview vivo da Landing Page à direita (Desktop/390px) | Edita a página da clínica com feedback visual imediato, estilo PageCraft |
| Agência & API (`/admin/agencia`) | Cartões de clínicas ativas + criador instantâneo de clínica-demo + console de webhooks/API | Permite escalar várias clínicas e conectar ZapFlow/Garimpo/n8n |
| Pedágio (`/admin/pedagio`) | Palco central com cancela animada e checklist interativo | Assinatura cultural dos projetos gratuitos do Matheus |
| Landing Page (`/` e `/c/:slug`) | Editorial clínico em capítulos com ritmo 1×/2×/3× + drawer de agendamento Pix direto | Converte visitante frio em consulta agendada com sinal pago sem esperar recepcionista |
| Modo TV (`/tv/:slug`) | Placar tipográfico gigante de senha/nome atual + fila lateral dos próximos 4 | Legível a 5 metros na TV da recepção, com chamada por voz |

## 7. Rotina de verificação visual

1. Rodar `node ../references/cara-propria/scripts/varredura.mjs .` e corrigir todos os ERROs.
2. Subir o app (`npm run build && npm start`) em `http://127.0.0.1:4320`.
3. Abrir no navegador (`openbot_browser`) em `360px`, `390px` e `1440px`, temas claro e escuro.
4. Executar `../references/cara-propria/scripts/medir-no-navegador.js` via evaluate e zerar overflow horizontal, texto pequeno, alvo de toque < 44px e contraste ruim.
5. Passar a lista `10-anti-ia.md` item por item antes de concluir.
