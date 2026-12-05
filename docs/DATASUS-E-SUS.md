# Motor DATASUS / SIA-SUS, Anti-Glosa e Prefeituras

Um dos grandes diferenciais do Pulso é o motor nativo de inteligência do SUS em `server/datasus.mjs`, que elimina planilhas manuais e reduz glosas no faturamento ambulatorial (BPA/APAC).

---

## 1. Coleta Segura Direto do FTP Oficial

- **Fonte oficial:** `ftp://arpoador.datasus.gov.br/siasus/sia/BDSIA{YYYY}{MM}{rev}.exe` (ex.: `BDSIA202610b.exe`, `BDSIA202611a.exe`).
- **Segurança por design:** os pacotes mensais do DATASUS são distribuídos como arquivos autoextraíveis (`.exe`). O Pulso **nunca executa o binário** — ele localiza a assinatura do cabeçalho **7z** dentro do arquivo, fatia apenas o payload compactado e extrai os arquivos `.DBF` com segurança.
- **Parser DBF nativo:** lê diretamente os 27 arquivos `.DBF` do pacote oficial e indexa tudo no banco dedicado `data/sus.sqlite`.

---

## 2. O Que Fica Indexado Localmente (`data/sus.sqlite`)

- **6 competências históricas** para comparação temporal.
- **5.572 procedimentos SIGTAP** (códigos, descrições, valores ambulatoriais/hospitalares e regras).
- **15.615 códigos CID-10** (usados também no autocomplete do prontuário SOAP no CRM).
- **Regras de compatibilidade:** relações Procedimento × CBO (1,17M+ registros), Procedimento × CID-10 (489k+ registros), faixas de idade, sexo e quantidade máxima.
- **5.722 municípios IBGE** com dados de referência/Teto PAB para simulações municipais.

---

## 3. Funcionalidades no Painel (`/admin/sus`)

1. **Diff Cirúrgico Mensal (`GET /api/sus/diff`):**
   - Compara competências (ex.: `10/2026 → 11/2026`).
   - Destaca procedimentos **novos**, **revogados** (alerta imediato contra glosa seca), **reajustes de valor** (`oldCents` → `newCents` e `pctChange`) e **mudanças de regra**.
2. **Validador Anti-Glosa BPA/APAC (`POST /api/sus/validate`):**
   - Testa antes do faturamento a combinação **Procedimento × CBO × CID-10 × Idade × Sexo × Quantidade**, apontando exatamente o motivo de eventual glosa.
3. **Simulador de Edital de Prefeitura + Dossiê Técnico A4 (`POST /api/sus/simulate`):**
   - Permite selecionar município IBGE, procedimentos e multiplicador contratual (`1x`, `1,5x`, `2x` Tabela SUS) para projetar faturamento mensal/anual e gerar um **Dossiê Técnico pronto para impressão A4** (`@media print`).
4. **Sincronização em 1 Clique (`POST /api/sus/sync`):**
   - Lista pacotes disponíveis no FTP oficial e atualiza a base local sob demanda.

