# Visão do Produto — O que é o Pulso

O **Pulso** é uma plataforma completa e open-source (licença MIT) para gestão, conversão e faturamento de **clínicas particulares** (médicas, odontológicas, estética, fisioterapia e psicologia) e **clínicas credenciadas a Prefeituras e ao SUS**.

Ele foi desenhado para rodar **local-first** em um único servidor Node.js + SQLite nativo (sem precisar de Postgres, Redis ou Docker obrigatório), entregando em 60 segundos o que normalmente exigiria 3 a 5 SaaS desconectados.

---

## O Problema que o Pulso Resolve

Clínicas perdem **R$ 8.000 a R$ 45.000/mês** em cinco vazamentos concretos:

1. **Vácuo do WhatsApp:** o paciente procura consulta fora do horário comercial, encontra só um botão de WhatsApp sem resposta e agenda na concorrência.
2. **Cemitério de Faltas (No-Show de 20% a 35%):** sem sinal financeiro via Pix e sem confirmação em 1 clique, horários confirmados viram cadeira vazia.
3. **Gaveta de Orçamentos Mortos:** avaliações viram "vou pensar" e ninguém acompanha com cadência nem script pronto.
4. **Cemitério de Retornos (LTV zerado):** pacientes antigos que já confiam na clínica nunca são reativados no prazo ideal (limpeza, revisão, retorno).
5. **Glosa e Cegueira no SUS / Prefeituras:** clínicas credenciadas faturam BPA/APAC com procedimentos revogados, CBO/CID incompatíveis ou perdem reajustes e oportunidades de credenciamento municipal porque não acompanham as atualizações mensais do DATASUS.

---

## Como o Pulso Ataca Cada Vazamento (Método Hormozi)

$$\text{Valor} = \frac{\text{Resultado dos Sonhos} \times \text{Probabilidade Percebida}}{\text{Tempo de Espera} \times \text{Esforço e Sacrifício}}$$

- **Agendamento 24h com Sinal Pix Real:** o paciente escolhe especialidade, profissional e horário livre direto na Landing Page, sem double-booking (`409`), gera **QR Code Pix EMVCo/CRC16** padrão Banco Central na hora e baixa o convite `.ics`.
- **Portal Self-Service do Paciente:** links únicos para confirmar/reagendar (`/confirmar/:token`), preencher pré-triagem digital (`/triagem/:token`) e aprovar propostas de tratamento com Pix (`/p/:token`).
- **Raio-X do Dia & Radar de Recuperação:** mostra imediatamente quanto caixa já está garantido hoje, quanto está em risco por falta de sinal e entrega filas priorizadas em `R$` com scripts de WhatsApp prontos.
- **Prontuário & CRM Integrados ao SUS:** Kanban de 6 etapas com Ficha 360°, evolução SOAP, autocomplete oficial de **15.615 códigos CID-10** e **5.572 procedimentos SIGTAP**, além de impressão A4 limpa (Receita, Atestado e Guia).
- **Radar SUS & Prefeituras:** sincroniza direto do FTP oficial do DATASUS, mostra o Diff mensal (novos, revogados, altas/quedas de valor e mudanças de regra), valida BPA/APAC antes de faturar e simula editais de prefeitura com dossiê técnico A4.

---

## Para Quem o Pulso Foi Feito

1. **Donos de Clínicas e Consultórios:** substitui múltiplos sistemas caros e fecha os vazamentos de caixa com operação simples para recepção e profissionais.
2. **Desenvolvedores e Agências (Modo Agência):** permite hospedar uma instância e clonar uma **Clínica-Demo personalizada em segundos** para apresentar ao vivo no celular do prospect, conectando automações via **API v1** e **Webhooks HMAC** (ZapFlow, n8n, Make).
3. **Comunidade Open-Source:** código aberto sob licença MIT, instaladores 1-clique (`instalar.sh` / `instalar.ps1`), `Dockerfile` pronto para VPS/Dokploy e módulo **Pedágio** como assinatura cultural do projeto.

