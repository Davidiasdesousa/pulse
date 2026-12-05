# Contexto Consolidado, Histórico e Auditorias

Este documento preserva todo o histórico de construção, decisões técnicas, correções de auditoria e estado real do repositório **Pulso**.

---

## 1. Linha do Tempo de Commits e Marcos

| Commit | Marco | Resumo |
| --- | --- | --- |
| `8063952` | `M00` | Fundação do Pulso, Design System base, roadmap de 22 ciclos e ativos clínicos. |
| `c3df3d1` | `M01` | Banco SQLite multi-clínica, seed realista, Pix EMVCo/CRC16 e gerador ICS. |
| `fb4cc0e` | Escopo | Inclusão do pilar DATASUS SIA-SUS, Diff mensal, Anti-Glosa e Prefeituras. |
| `936437c` | `M02` | Servidor Express 5, autenticação segura (`HttpOnly`) e API pública de agendamento. |
| `a51d730` | `M03` | API Admin: Raio-X, Agenda Blindada, CRM Kanban, Ficha 360° e Prontuário. |
| `aab34e1` | `M04` | Radar de Recuperação, Financeiro Pix, Estúdio, Modo Agência, Webhooks e API v1. |
| `eeb2ed0` | `M05` | Motor DATASUS SIA-SUS (FTP, parser DBF, Diff, Anti-Glosa e Simulador Prefeituras). |
| `0749139` | `M06` | Design System CSS, cliente API tipado, `AdminShell` e `AuthGate`. |
| `3ca7bb9` | `M07` | Landing Page pública Clinical com copy Hormozi e 3 paletas curadas. |
| `7b1ac3f` | `M08` | Widget de agendamento em 4 passos com sinal Pix EMVCo e download `.ics`. |
| `89db472` | `M09` | Portal público do paciente (`/confirmar`, `/triagem`, `/p/:token`). |
| `f0b685e` | `M10` | Tela 1 Admin: Raio-X de Sangria & Pulso do Dia. |
| `45ce63c` | `M11` | Tela 2 Admin: Agenda Blindada (Dia/Semana), Sala de Espera ao vivo, encaixes e bloqueios. |
| `d7f7785` | `M12`–`M22` | Conclusão completa: Modo TV por Voz, CRM + Prontuário CID-10/SIGTAP, Radar Hormozi, Radar SUS, Financeiro, Estúdio, Agência, Pedágio, Onboarding, Bundle Splitting, Testes (10/10) e empacotamento open-source (`Dockerfile`, instaladores, `README.md`). |
| `675877a` | Polish 1 | Alinhamento de componentes de `M13`–`M18` e correção dos campos reais do Diff SUS (`oldCents` → `newCents`, `pctChange`). |
| `a489fda` | Polish 2 | Aplicação da skill **Impeccable** (`Operate` + `Distill` + `Craft Floor`), correção de 18 variáveis CSS indefinidas e fix do falso positivo de alerta `Alergia`. |
| `48fd14a` | Redesign | Redesign completo do Painel Admin no estilo **Bento Grid + Sidebar Escura** (`#141519` + `#D8F852` + `#EAEDF2`). |
| `55d1516` | Auditoria | Auditoria nas 9 telas do Admin com correção de bugs visuais e funcionais (detalhados abaixo). |

---

## 2. Bugs Encontrados e Corrigidos nas Auditorias Pós-M22

1. **Diff SUS exibindo `R$ 0,00`:** corrigido o mapeamento dos campos reais `oldCents`, `newCents` e `pctChange` em `AdminSusRadar.tsx`.
2. **18 variáveis CSS indefinidas:** alinhadas em `tokens.css` e `modules-polish.css`, corrigindo botões quadrados e bordas quebradas.
3. **Falso positivo de Alergia no CRM:** corrigido em `AdminCrm.tsx` para não disparar badge de alerta quando o texto é `"Nenhuma conhecida"`.
4. **Cards invisíveis (branco no branco) em Recuperação e Financeiro:** corrigida especificidade CSS em `modules-polish.css` para preservar fundo escuro `#181A20` com texto claro em `.panel-action` e `.kpi-card.is-hero`.
5. **Scripts WhatsApp vazios no Radar de Recuperação:** o backend retornava `scriptText` e o front lia `item.script`; corrigido em `AdminRadar.tsx`.
6. **Etapas da Ficha 360° desalinhadas do Kanban:** `PatientDrawer360.tsx` sincronizado para usar as mesmas 6 etapas oficiais do CRM Kanban (`Confirmado (Pix)`, `Retorno VIP`, etc.).
7. **Impressão A4 com sidebar/botões vazando:** adicionada regra `@media print` em `modules-polish.css` ocultando sidebar, topbar e `.no-print`.

---

## 3. Estado Atual de Verificação

- **TypeScript (`npm run typecheck`):** `0` erros.
- **Build de produção (`npm run build`):** OK com bundle splitting por tela.
- **Testes automatizados (`npm test`):** `10/10` passando (Pix EMVCo/CRC16, ICS, parser DBF, Diff DATASUS, Anti-Glosa, Simulador Prefeitura, Auth, E2E completo com conflito `409`, isolamento multi-clínica e API v1).
- **Auditoria no navegador (`1440px`):** todas as 9 rotas Admin verificadas com `0` imagens quebradas, `0` erros de renderização (`NaN`/`undefined`/`404`) e `0` overflow horizontal.

### Pontos Ainda Não Testados Clique a Clique (Backlog de QA Manual)
- Criação e exclusão real de webhook em `/admin/agencia`.
- Submissão do formulário de cadastro de novo paciente dentro da Ficha 360°.
- Inspeção visual completa em **tema escuro** e viewport mobile estreita (**`360px`**) em todas as 9 telas após o redesign Bento.
- Remoção opcional de linha lateral residual nos 3 primeiros cards da Sala de Espera na Agenda (seletor específico em `admin.css`).

