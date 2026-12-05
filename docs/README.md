# Documentação do Pulso

Bem-vindo à central de documentação e contexto completo do **Pulso** — sistema open-source (MIT), local-first, para clínicas particulares e clínicas credenciadas a Prefeituras/SUS.

## Mapa da Documentação

| Documento | O que você encontra |
| --- | --- |
| [VISAO-DO-PRODUTO.md](./VISAO-DO-PRODUTO.md) | O que é o Pulso, dores reais que resolve (método Hormozi), pilares do produto e modelos de uso (Clínica, Agência, Open-Source). |
| [MODULOS-E-TELAS.md](./MODULOS-E-TELAS.md) | Explicação detalhada de cada tela pública e das 9 telas do Painel Admin, fluxos ponta a ponta e prints reais. |
| [ARQUITETURA-E-API.md](./ARQUITETURA-E-API.md) | Stack técnica, estrutura de pastas, bancos SQLite, Pix EMVCo/CRC16, ICS, catálogo completo de endpoints REST, API v1 e Webhooks HMAC. |
| [DATASUS-E-SUS.md](./DATASUS-E-SUS.md) | Como funciona o motor oficial do SIA-SUS/DATASUS, leitura segura de `BDSIA*.exe`, Diff mensal, Validador Anti-Glosa BPA/APAC e Simulador de Prefeituras. |
| [DESIGN-E-EVOLUCAO-UX.md](./DESIGN-E-EVOLUCAO-UX.md) | Design System atual (Bento Grid + Sidebar escura + acento verde-lima), tokens CSS, diretrizes Impeccable e regras de impressão A4. |
| [CONTEXTO-E-HISTORICO.md](./CONTEXTO-E-HISTORICO.md) | Linha do tempo completa (M00–M22 + refinamentos + redesign + auditoria), commits, bugs já corrigidos e pendências conhecidas. |

## Documentos de Referência na Raiz do Repositório

- [../README.md](../README.md) — Guia rápido de instalação e execução em 1 minuto.
- [../PRODUCT-HORMOZI.md](../PRODUCT-HORMOZI.md) — Blueprint original de produto.
- [../DESIGN.md](../DESIGN.md) — Especificação base do sistema visual e rotina de verificação.
- [../ROADMAP.json](../ROADMAP.json) — Mapa estruturado dos 22 ciclos (`M00`–`M22`).
- [../SPRINT-LOG.md](../SPRINT-LOG.md) — Diário técnico detalhado da execução dos ciclos.

## Subir o Projeto em 1 Minuto

```bash
npm install
npm run build
npm start
```

- **Landing Page Pública:** `http://127.0.0.1:4320`
- **Painel Admin:** `http://127.0.0.1:4320/admin` *(clique em **Entrar com 1 clique na Demo**)*
- **Modo TV (Recepção):** `http://127.0.0.1:4320/tv/dra-helena-vilar`

