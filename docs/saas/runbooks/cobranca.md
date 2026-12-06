# Runbook: cobrança pelo Asaas (M7)

Como ligar a cobrança, testar de ponta a ponta no sandbox do Asaas e operar os casos comuns.
O código fica em `server/billing/` (cliente `asaas.mjs`, checkout `checkout.mjs`, webhook
`webhook.mjs`, máquina de estados `estado.mjs`, crons `crons.mjs`).

## 1. Configuração

| Variável | Onde | Valor |
|---|---|---|
| `ASAAS_API_KEY` | api e worker | chave da conta Asaas (sandbox: `$aact_hmlg_...`; produção: `$aact_prod_...`) |
| `ASAAS_ENV` | api e worker | `sandbox` (padrão) ou `production`. O cliente avisa no log se a chave é de outro ambiente |
| `ASAAS_WEBHOOK_TOKEN` | api | segredo longo e aleatório (ex.: `openssl rand -hex 32`). O mesmo vai no cadastro do webhook no Asaas |
| `PULSO_CARENCIA_DIAS` | api e worker | carência depois do atraso (padrão 7, DUVIDAS Q7) |
| `PULSO_DIAS_ATE_PURGE` | worker | dias de leitura e exportação depois do cancelamento (padrão 90) |

Os preços dos planos ficam no superadmin (Planos). Plano com preço 0 aparece como "preço a definir"
e não pode ser contratado (409 `PLAN_NOT_PURCHASABLE`): defina o preço antes de testar.

### Webhook no Asaas

No painel do Asaas (sandbox: <https://sandbox.asaas.com>), em Integrações > Webhooks:

1. URL: `https://app.<raiz>/api/public/billing/asaas` (em dev, um túnel para `http://127.0.0.1:4320`).
2. Token de autenticação: o valor de `ASAAS_WEBHOOK_TOKEN`.
3. Versão da API v3, fila sincronizada ligada, e os eventos de **cobrança** (`PAYMENT_*`) e de
   **assinatura** (`SUBSCRIPTION_*`).
4. Salve e confira que o Asaas mostra a fila ativa (sem pausa por erro).

O webhook responde 200 para evento repetido (`event_id` único) e para conta desconhecida (fica
registrado em `billing_events` com `account_id` nulo). Token errado: 401. Sem
`ASAAS_WEBHOOK_TOKEN` no servidor: 503 (recusa tudo).

## 2. Roteiro e2e no sandbox (manual)

Pré-requisitos: chave do sandbox, webhook cadastrado (seção 1), preço definido no plano
"Profissional" (por exemplo R$ 199,00) e um superadmin com TOTP.

1. **Cadastro:** crie uma conta nova em `/cadastro`. Confira em `/admin` a faixa "teste grátis".
2. **Checkout:** em `/admin/conta`, escolha "Profissional", informe um CPF válido de teste (ex.:
   `24971563792`) e clique em Contratar. Esperado: "Assinatura criada", botão "Pagar fatura".
   - No Asaas: um cliente com `externalReference` = id da conta e uma assinatura mensal de R$ 199,00
     com vencimento no fim do teste.
   - No banco: `accounts.asaas_customer_id`, `subscriptions.asaas_subscription_id` e `invoice_url`.
   - A conta continua `trial` e sem plano até o pagamento.
3. **Pagamento:** abra a fatura pelo botão e pague no sandbox (Pix ou cartão de teste
   `5162306219378829`, validade futura, CVV `318`), ou use "Confirmar pagamento" no painel do sandbox.
   Esperado em segundos: webhook `PAYMENT_CONFIRMED` (ou `PAYMENT_RECEIVED`) e a conta vira
   `active` com o plano "profissional". A faixa some.
4. **Troca de plano:** volte em `/admin/conta`, escolha "Essencial" e clique em Trocar plano.
   Esperado: `PUT /subscriptions/{id}` no Asaas com o valor novo e `updatePendingPayments`;
   como a conta já pagou, o plano da conta muda na hora.
5. **Atraso:** no sandbox, mude o vencimento da próxima cobrança para ontem (ou espere o
   vencimento). Esperado: `PAYMENT_OVERDUE`, conta `overdue` com `grace_until` = agora + 7 dias,
   e-mail "Pagamento em atraso" na outbox/SMTP, faixa amarela no painel.
6. **Carência vencida:** no banco de teste, `UPDATE accounts SET grace_until = '2000-01-01' ...`
   e rode o cron (seção 3). Esperado: `read_only`, e-mail "somente leitura", faixa vermelha,
   botões de gravar apagados e escrita respondendo 423. O site público mostra
   "temporariamente indisponível".
7. **Regularização:** pague a fatura atrasada. Esperado: `active` de novo e site de volta.
8. **Cancelamento:** apague a assinatura no painel do Asaas. Esperado: `SUBSCRIPTION_DELETED`,
   conta `cancelled` com `cancelled_at`; leitura e exportação por 90 dias e depois o cron agenda
   `tenant.export` e `tenant.purge` (M10).

Registre data, conta e resultado de cada passo no PR do go-live (M11).

## 3. Crons de cobrança

`registerBillingCrons(boss, deps)` (em `server/billing/crons.mjs`) agenda a fila `billing.daily`
às 08:00 America/Sao_Paulo no pg-boss do worker. Cada execução roda, nesta ordem:

1. aviso de fim do teste (D-3 e D-0, e-mail);
2. teste vencido → `read_only` (e-mail);
3. carência vencida → `read_only` (e-mail);
4. reconciliação com `listPayments` (pagamento que o webhook perdeu);
5. cancelada há mais de 90 dias → enfileira `tenant.export` e `tenant.purge` (dry-run; M10).

Cada ação grava uma linha em `billing_events` com `provider = 'pulso'` e um `event_id` próprio
(`cron:<acao>:<conta>:<referencia>`), então rodar duas vezes no mesmo dia não manda e-mail em
dobro. Para rodar à mão (dev): `node -e "import('./server/billing/crons.mjs').then(m => m.rodarCronsCobranca(...))"`
ou pelo worker quando a fila da trilha A estiver integrada.

## 4. Casos de operação

- **Conta presa em `read_only` mas pagou:** confira o evento em Superadmin > Cobrança (lista de
  eventos). Se o webhook não chegou, a reconciliação do dia seguinte resolve; para resolver já,
  Superadmin > Conta > Reativar (com motivo).
- **Estorno ou chargeback:** a conta vai para `suspended` (só leitura e exportação). Só o superadmin
  reativa, depois de falar com o cliente.
- **Forçar um status para teste manual (staging):** Superadmin > Cobrança > "Forçar status"
  (só o papel `owner`, com motivo; fica na auditoria da plataforma).
- **Evento com erro:** a coluna `error` de `billing_events` diz o motivo (`conta desconhecida` ou
  `sem efeito: ...`). Evento sem efeito é normal (ex.: atraso antigo depois de um pagamento).
