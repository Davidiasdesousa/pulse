# Pulso — Blueprint de Produto (Método Alex Hormozi)

## A Dor Real (Zero Jargão Genérico)

Clínicas médicas, odontológicas, de estética, fisioterapia e psicologia no Brasil não quebram por falta de "presença digital". Elas sangram **R$ 8.000 a R$ 45.000 todo mês** em 4 vazamentos concretos:

1. **Vácuo do WhatsApp:** Paciente procura especialista às 21h. O site só tem um link "Falar no WhatsApp". Ninguém responde até o dia seguinte → paciente marca na concorrência.
2. **Cemitério de Faltas (No-Show 20–35%):** Cadeira vazia por falta de compromisso financeiro. Sem **Sinal no Pix** e sem confirmação 1-clique, 1 em cada 4 horários vira prejuízo seco.
3. **Gaveta de Orçamentos Mortos:** Avaliações feitas que viram "vou pensar" e morrem no caderno porque ninguém tem fila nem script pronto para resgatar.
4. **Cemitério de Retornos (LTV Zero):** Paciente que fez limpeza, botox ou revisão há 6 meses nunca mais foi chamado, mesmo já confiando na clínica.

## Equação de Valor do Hormozi Aplicada

$$\text{Valor} = \frac{\text{Resultado dos Sonhos} \times \text{Probabilidade Percebida}}{\text{Tempo de Espera} \times \text{Esforço e Sacrifício}}$$

- **Resultado dos Sonhos:** Agenda cheia de pacientes que pagam sinal via Pix antes de entrar, zero cadeira vazia, orçamentos resgatados no WhatsApp em 1 clique e um site nível agência que converte 24h por dia.
- **Probabilidade Percebida:** Raio-X de Sangria em R$ reais na primeira tela + Pix BR Code padrão BACEN real + confirmação self-service que atualiza a agenda sozinha + proposta de tratamento online com aceite e Pix.
- **Tempo de Espera → 60 segundos:** `npm start` sobe tudo com SQLite nativo (sem Docker/Postgres obrigatório), já pronto com 2 clínicas demonstrativas e 1 clique para personalizar.
- **Esforço → Mínimo:** Tudo integrado num único servidor (Landing Page + Agendamento + Pix + Pré-Triagem + TV de Recepção + CRM Kanban + Prontuário + Radar de Recuperação + Financeiro).

## Como o Pulso Faz Dinheiro de Verdade

1. **Para a Clínica:** Elimina R$ 300–800/mês de 3 SaaS desconectados e salva R$ 5.000–30.000/mês em faltas evitadas + orçamentos e retornos recuperados.
2. **Para Devs e Agências (Modo Agência):** Instala 1 instância na VPS, clona uma **Clínica-Demo** com o nome do prospect em 30 segundos (mesma mecânica de ouro do `garimpo`), mostra funcionando ao vivo no celular do doutor e vende por **R$ 1.500–3.000 de setup + R$ 297–597/mês**.
3. **Para Distribuição Gratuita (deidegraca.com.br):** Open-source MIT com módulo **Pedágio**, webhooks prontos para conectar ao **ZapFlow** e **n8n**, instaladores 1-clique (`instalar.sh` / `instalar.ps1`) e `Dockerfile` para Dokploy.

## Pilar 5 — Inteligência DATASUS / SIA-SUS & Credenciamento de Prefeituras

- Conecta direto ao FTP oficial tp://arpoador.datasus.gov.br/siasus/sia/BDSIA{AAAAMM}{rev}.exe, fatia o payload 7z sem executar o .exe e indexa as 6 competências históricas + 15.615 CIDs + 1,17M regras de CBO + 489k regras de CID + 5.722 municípios IBGE/Teto PAB.
- **Diff Cirúrgico Mensal:** mostra exatamente o que entrou de novo, o que foi **revogado** (evita glosa seca!), onde o SUS **subiu ou cortou o valor** (ex.: +140% a +361% em procedimentos específicos) e quais regras de idade/sexo/quantidade mudaram.
- **Validador Anti-Glosa BPA/APAC:** testa Procedimento × CBO × CID-10 × Idade × Sexo × Compatibilidade antes de faturar.
- **Simulador de Edital de Prefeitura + Dossiê A4:** calcula faturamento com Prefeituras/Consórcios (1x, 1,5x, 2x Tabela SUS) e imprime o dossiê técnico pronto para credenciamento.
