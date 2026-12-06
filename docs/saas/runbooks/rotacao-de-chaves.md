# Runbook: rotação de chaves e segredos

Quando usar: segredo vazado (ou suspeita), pessoa com acesso saindo, ou troca periódica. Os segredos de produção ficam nas variáveis marcadas como secretas no Coolify (M9a-T5) [a confirmar na M9]. Gere valores novos com `openssl rand -hex 32`.

Regra geral: a api e o worker leem as variáveis no boot. Trocar uma variável = redeploy (ou restart) das duas aplicações [a confirmar na M9].

## 1. Inventário

| Segredo | Onde é usado | Efeito de trocar | Seção |
|---|---|---|---|
| `PULSO_SECRET_KEY` (chave mestra) | api e worker | nenhum, com a anterior em `PULSO_SECRET_KEY_ANTERIOR` até o `secrets.reencrypt` zerar; sem ela, os segredos cifrados deixam de abrir | 2 |
| Formato antigo `enc1:` dos segredos de clínica | banco | nenhum para a clínica | 3 |
| `PULSO_EVOLUTION_API_KEY` (= `AUTHENTICATION_API_KEY` da Evolution) | api, worker e Evolution | WhatsApp para de enviar e conectar até as três baterem | 4 |
| Token do webhook de cada instância | `wa_connections.managed_token_hash` | só a clínica | 4 |
| `ASAAS_API_KEY` | api e worker | checkout e reconciliação | 5 |
| `ASAAS_WEBHOOK_TOKEN` | api e painel do Asaas | webhook recusado (401) até os dois baterem | 5 |
| `PULSO_SMTP_PASS` (e usuário) | worker (e api) | e-mails falham até bater | 6 |
| `PULSO_TURNSTILE_SECRET` e `PULSO_TURNSTILE_SITE_KEY` | api | cadastro recusado até baterem | 6 |
| `PULSO_S3_ACCESS_KEY` e `PULSO_S3_SECRET_KEY` | api e worker | app não sobe com credencial recusada | 6 |
| Senha do Postgres (`DATABASE_URL`) | api, worker e migrate | app não conecta até bater | 6 |
| Token da Cloudflare (DNS challenge do Traefik) | Coolify | certificado wildcard não renova | [a confirmar na M9] |
| Sessões dos usuários | tabela `sessions` | todos entram de novo | 7 |
| TOTP do superadmin | `platform_admins.totp_secret_enc` | o admin cadastra de novo | 7 |
| Chaves de API e segredos de webhook das clínicas | Agência & API, na tela da clínica | só a clínica | 7 |

## 2. Chave mestra (`PULSO_SECRET_KEY`)

O que ela protege:

- segredos de clínica no formato `v2:<clinicId>:...` (`wa_connections.config_enc`: credenciais da Meta e dos gateways de WhatsApp; `clinic_ai.config_enc`: chave e endpoint da IA), com uma subchave por clínica (HKDF da chave mestra, M10-T2);
- o TOTP dos superadmins (`enc1:`);
- as assinaturas dos links de exportação e do acompanhamento do `sus.sync`.

**Como a rotação funciona** (`server/secrets.mjs`, M11a): a chave que sai vai para `PULSO_SECRET_KEY_ANTERIOR`, **só para leitura**. Quem não abre com a chave atual tenta a anterior: segredos de clínica (`v2` e `enc1`), TOTP da plataforma e a assinatura dos links de exportação e do `sus.sync`. Tudo o que é cifrado de novo usa a atual. O job `secrets.reencrypt`, com a anterior no ambiente, regrava com a atual os segredos de clínica e os TOTP que só abrem com a anterior. A fronteira entre clínicas continua valendo: a anterior nunca abre o `v2` de outra clínica.

**Rotação planejada ou chave vazada:**

1. Gere a nova: `openssl rand -hex 32`. Guarde no cofre, **fora** do backup do banco.
2. Na api e no worker, ao mesmo tempo [a confirmar na M9]: `PULSO_SECRET_KEY_ANTERIOR` = a chave atual e `PULSO_SECRET_KEY` = a nova. Faça o redeploy. Todas as réplicas precisam do mesmo par. Ninguém precisa recadastrar nada.
3. Rode o `secrets.reencrypt` na hora (comando da seção 3) ou espere o cron das 04:45. Confira o resultado no job (`recifrados`, `ilegiveis`, `porTabela` com `wa_connections`, `clinic_ai` e `platform_admins`) e rode de novo até `recifrados` = 0.
4. Confira que nada mais depende da anterior. Rode o job **uma última vez ainda com a anterior**: `recifrados` = 0 e `ilegiveis` = 0. `ilegiveis` maior que 0 são valores que não abrem com nenhuma das duas (o log do worker diz a tabela e o id); a clínica salva a credencial de novo, ou o superadmin refaz o TOTP (`node scripts/superadmin.mjs --email <login> --reset-totp`).
5. Tire `PULSO_SECRET_KEY_ANTERIOR` da api e do worker e faça o redeploy. Links de exportação assinados com a chave velha e ainda válidos passam a dar 403 (vencem em 72 h; quem precisar gera outro).
6. Se a chave vazou, faça os passos 2 a 5 no mesmo dia: enquanto a anterior está no ambiente, um dump antigo do banco continua legível com ela. Se ela vazou junto com um dump, trate como incidente de dados ([incidente](incidente.md)) e peça às clínicas que troquem na origem os segredos de terceiros que guardaram (Meta, provedor de IA).

**Se a chave antiga se perdeu** (não dá para pôr em `PULSO_SECRET_KEY_ANTERIOR`): os segredos cifrados com ela não abrem mais.

- Superadmins refazem o TOTP: `node scripts/superadmin.mjs --email <login> --reset-totp`.
- Clínicas com WhatsApp pela Meta ou por gateway e clínicas com IA salvam as credenciais de novo (Conexões e IA da clínica). Liste quem precisa:

  ```sql
  SELECT clinic_id, provider FROM wa_connections WHERE config_enc <> '' AND config_enc IS NOT NULL;
  SELECT clinic_id FROM clinic_ai WHERE config_enc <> '' AND config_enc IS NOT NULL;
  ```

  A lista também traz as clínicas no WhatsApp gerenciado (Evolution): o `config_enc` delas guarda só a marca `{ instancia }`. O token do webhook é guardado como hash, sem a chave mestra, e a sessão fica na Evolution. Se a tela de Conexões mostrar algo errado, Desconectar e Conectar regrava a marca.

## 3. Formato antigo dos segredos de clínica (`enc1:` para `v2`)

O job `secrets.reencrypt` roda todo dia às 04:45 e passa os segredos de clínica ainda em `enc1:` (chave mestra direta) para `v2` (chave da clínica). É idempotente e só mexe no que está no formato antigo.

Quanto falta:

```sql
SELECT 'wa_connections' AS tabela, count(*) FROM wa_connections WHERE config_enc LIKE 'enc1:%'
UNION ALL SELECT 'clinic_ai', count(*) FROM clinic_ai WHERE config_enc LIKE 'enc1:%';
```

Para rodar agora, sem esperar o cron:

```bash
node --input-type=module <<'EOF'
import { createJobs } from "./server/jobs/boss.mjs";
const jobs = await createJobs({ databaseUrl: process.env.DATABASE_URL, consume: false });
try {
  console.log(await jobs.enqueue("secrets.reencrypt", {}, { singletonKey: "secrets.reencrypt" }));
} finally {
  await jobs.stop();
}
EOF
```

O resultado fica no job (`recifrados`, `ilegiveis`, `ocupado`):

```sql
SELECT state, completed_on, output FROM pgboss.job WHERE name = 'secrets.reencrypt' ORDER BY created_on DESC LIMIT 3;
```

`ilegiveis` maior que 0 são valores que nem a chave atual nem a `PULSO_SECRET_KEY_ANTERIOR` (se houver) abrem: chave perdida ou valor corrompido. Eles ficam como estão; a clínica salva a credencial de novo.

O job roda no **worker**: é lá que `PULSO_SECRET_KEY_ANTERIOR` precisa estar durante a rotação. Quem só enfileira (o trecho acima) não precisa de chave nenhuma.

**Depois que a contagem chegar a 0:** ligue `PULSO_SECRETS_V1_RECUSAR=1` na api e no worker. Com ela, um `enc1:` lido como segredo de clínica é recusado (devolve vazio), e o TOTP da plataforma, que não é de clínica, continua em `enc1:`. A variável chega com o commit `0ad1886` da `saas/m10y` (ainda sem merge na `saas/m10` em 06/12/2026).

## 4. Evolution

**Chave global** (`AUTHENTICATION_API_KEY` da Evolution = `PULSO_EVOLUTION_API_KEY` do Pulso). Ela dá controle de todas as instâncias.

1. Gere a nova (`openssl rand -hex 32`).
2. Troque nos três lugares em sequência rápida: o serviço Evolution, a api e o worker [a confirmar na M9]. Entre a troca na Evolution e o redeploy do Pulso, o `wa.send` falha (a mensagem fica "não enviada" para reenviar) e o Conectar dá erro. Faça fora do horário de pico.
3. Confira: `node scripts/evolution-smoke.mjs` com `PULSO_EVOLUTION_URL` e `PULSO_EVOLUTION_API_KEY` novos (a chave errada tem que dar 401) e o bloco WhatsApp do `/superadmin/sistema` com estado ao vivo.

As sessões das instâncias não dependem da chave global e continuam conectadas.

**Token do webhook de uma clínica** (`?token=pevo_...`): troca no Desconectar e Conectar da clínica ([whatsapp.md, seção 4](whatsapp.md#4-reconectar)). O token anterior vale até a Evolution aceitar o novo e mais 5 min.

## 5. Asaas

**`ASAAS_API_KEY`:** gere a chave nova no painel do Asaas (Integrações), troque na api e no worker, faça o redeploy e só então revogue a antiga no painel [a confirmar na M9: se o Asaas mantém as duas válidas ao mesmo tempo]. Confira em `/admin/conta` de uma conta de teste que o checkout abre, e no log que não há aviso de chave de outro ambiente (`ASAAS_ENV`).

**`ASAAS_WEBHOOK_TOKEN`:**

1. Gere o novo (`openssl rand -hex 32`).
2. Troque no cadastro do webhook do Asaas e na api, o mais junto possível. No intervalo, o webhook responde 401 e o Asaas pode pausar a fila de webhooks.
3. No painel do Asaas, confira que a fila está ativa e reative se estiver pausada.
4. Pagamentos perdidos no intervalo voltam pela reconciliação diária (`billing.daily`). Para resolver já: [cobrança, seção 4](cobranca.md#4-casos-de-operação).

## 6. Outros segredos de serviço

- **SMTP** (`PULSO_SMTP_USER`, `PULSO_SMTP_PASS`): troque no provedor e no Pulso e faça o redeploy. E-mails que falharam no meio ficam `failed` na `email_outbox` (o `/system` mostra). Reenvie pela [fila acumulada](fila-acumulada.md#5-reprocessar-e-cancelar).
- **Turnstile** (`PULSO_TURNSTILE_SECRET` e `PULSO_TURNSTILE_SITE_KEY`): troque as duas juntas (painel da Cloudflare). O boot recusa o segredo sem a chave do site. Teste um cadastro.
- **S3** (`PULSO_S3_ACCESS_KEY`, `PULSO_S3_SECRET_KEY`): crie a credencial nova no provedor (com `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` e `s3:ListBucket`), troque na api e no worker, confira `GET /api/ready` = 200 e só depois apague a antiga. Com credencial recusada o app não sobe.
- **Senha do Postgres:** `ALTER ROLE <usuario> PASSWORD '<nova>';` e troque o `DATABASE_URL` da api, do worker e do pre-deployment [a confirmar na M9: no recurso de banco do Coolify a senha pode ser trocada pelo painel]. Conexões abertas continuam até fechar; faça o redeploy logo em seguida.

## 7. Acessos de pessoas

**Sessões.** Um usuário sai de todos os aparelhos em Meu perfil (`POST /api/auth/logout-all`). A troca de senha derruba as outras sessões dele, e a redefinição pelo e-mail derruba todas. Pelo banco:

```sql
DELETE FROM sessions WHERE user_id = '<userId>';   -- uma pessoa
DELETE FROM sessions;                               -- todo mundo, inclusive o superadmin e as sessões de suporte
```

A sessão guarda só o hash do token (SHA-256), sem a chave mestra: trocar a mestra não derruba ninguém, apagar as linhas sim.

**Superadmin.** TOTP perdido ou comprometido: `node scripts/superadmin.mjs --email <login> --reset-totp`. Pessoa saindo: `node scripts/superadmin.mjs --email <login> --remover` e apague as sessões dela.

**Chaves de API e webhooks das clínicas.** A clínica revoga a chave (`pls_...`) e gera o segredo novo do webhook em Agência & API. A plataforma não troca isso por ela.
