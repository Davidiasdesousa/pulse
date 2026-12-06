# Runbook: WhatsApp gerenciado (Evolution API)

Este runbook cobre o provedor `evolution_managed` (M5). A Evolution é da plataforma e cada clínica tem uma instância `pulso_<clinicId>`. A clínica não preenche nada: ela só lê o QR em **Conexões**. No SaaS (`PULSO_SAAS=1`) o Baileys dentro do processo não existe (M5-T5).

Versão fixada: `evoapicloud/evolution-api:v2.3.8`. Para trocar a versão, registre a decisão e rode `test/evolution-client.test.mjs` e `scripts/evolution-smoke.mjs` contra a versão nova.

## Mapa rápido

| O quê | Onde |
|---|---|
| Cliente HTTP da Evolution | `server/wa/evolution-client.mjs` |
| Conectar, QR, desconectar, envio pela fila | `server/whatsapp.mjs` (`connectManaged`, `qrManaged`, `disconnectManaged`, `processarEnvio`) |
| Normalização dos eventos | `server/wa/evolution-managed.mjs` |
| Webhook (`/api/public/whatsapp/<clinicId>/webhook?token=...`) | `server/routes-whatsapp.mjs` (`webhookGerenciado`) |
| Estado por clínica | `wa_connections.managed_*` (state, qr, user, error, token_hash, connect_until, next/last_send_at) |
| Filas | `wa.inbound` (eventos, na ordem por contato) e `wa.send` (1 mensagem por vez por instância) |
| Smoke sem celular | `node scripts/evolution-smoke.mjs` |

Variáveis de ambiente:

| Variável | Papel |
|---|---|
| `PULSO_EVOLUTION_URL` | URL da Evolution vista pelo Pulso. Em dev: `http://127.0.0.1:8095`. No Coolify: o nome do serviço na rede interna. |
| `PULSO_EVOLUTION_API_KEY` | chave global (header `apikey`). Nunca vai para o navegador. |
| `PULSO_EVOLUTION_WEBHOOK_BASE` | origem que a Evolution usa para chamar o Pulso. Em produção, ela ou `PULSO_PUBLIC_URL` é obrigatória: sem as duas, o Conectar dá 503 `WA_WEBHOOK_BASE_MISSING`, porque o Host do pedido nunca é usado. |
| `PULSO_SAAS=1` | provedores `evolution_managed,meta`; Baileys desligado |
| `PULSO_WA_PROVIDERS` | lista explícita de provedores. No SaaS, `baileys` sai mesmo se estiver na lista. |
| `PULSO_WA_SEND_INTERVAL_MS` | intervalo mínimo entre envios da mesma instância (padrão 1000 ms, contado do fim do envio anterior) |

Segurança: a Evolution fica **só na rede privada**. Ela nunca deve ter porta pública: no compose de dev ela publica só em `127.0.0.1:8095`, e no Coolify ela não tem domínio nem porta publicada. Em produção, `AUTHENTICATION_API_KEY` (a `PULSO_EVOLUTION_API_KEY` do Pulso) é **obrigatoriamente** uma chave forte e aleatória, nunca o `pulso-evolution-dev` do compose. Gere com `openssl rand -hex 32` e guarde nos segredos do Coolify. Ela dá controle de todas as instâncias. Na v2.3.8, as rotas `/instance/<nome>` respondem 404 para um nome que não existe **antes** de conferir a chave, então quem alcança a Evolution descobre quais instâncias existem.

## 1. Subir

Em dev:

```bash
docker compose -f docker-compose.dev.yml --profile whatsapp up -d   # evolution + evolution-postgres
node scripts/evolution-smoke.mjs                                    # cria, confere e apaga uma instância de teste
```

- O smoke espera a Evolution responder na raiz. A primeira subida migra o banco e leva de 30 a 60 s.
- Depois ele confere:
  - a chave errada recebe 401;
  - `createInstance` devolve o QR em PNG;
  - um nome repetido dá `EVOLUTION_CONFLICT`;
  - `setWebhook` funciona;
  - `connect` devolve o QR e o `connectionState` fica `connecting`;
  - o webhook chega ao host por `host.docker.internal:8096`. Se não chegar, é só aviso.
- Saída esperada: todas as linhas `ok` e `smoke da Evolution ok`.
- Para usar outra porta, defina `PULSO_EVOLUTION_PORT` no compose e `PULSO_EVOLUTION_URL` no smoke. Para o receptor de webhook, use `EVOLUTION_SMOKE_HOOK_PORT`.

No Pulso de dev (`.env`):

```
PULSO_EVOLUTION_URL=http://127.0.0.1:8095
PULSO_EVOLUTION_API_KEY=pulso-evolution-dev
PULSO_EVOLUTION_WEBHOOK_BASE=http://host.docker.internal:4320
PULSO_SAAS=1
```

Para derrubar: `docker compose -f docker-compose.dev.yml --profile whatsapp stop evolution evolution-postgres` (ou `down`). Os volumes `pulso-evolution-instances` e `pulso-evolution-pg` guardam as sessões. Apagá-los desconecta todas as instâncias.

Em produção (Coolify), suba a Evolution e o Postgres dela como serviços da mesma rede do Pulso, sem domínio público. O backup do banco `evolution` entra no backup de hora em hora (M9b-T1).

## 2. Conectar por QR

1. Um gestor abre **Conexões** e clica em **Conectar** (WhatsApp por QR Code).
2. O Pulso confere o limite de números do plano (`whatsapp_numbers`, na mesma tx que grava a conexão) e reserva o connect da clínica por até 90 s (`managed_connect_until`). Um segundo Conectar nesse meio-tempo recebe 409.
3. O Pulso grava o hash do token novo e cria `pulso_<clinicId>` com o webhook `.../webhook?token=pevo_...`.
4. O provider só muda para `evolution_managed` depois que a Evolution responde. Se ela falhar, a clínica fica como estava.
5. A tela consulta `GET /qr` a cada 3 s. O QR vale cerca de 40 s e a Evolution troca sozinho (`QRCODE_UPDATED`).
6. A pessoa lê o QR no celular: **WhatsApp > Dispositivos conectados > Conectar dispositivo**.
7. Chega `CONNECTION_UPDATE` com `state=open` e a tela mostra **Conectado** com o número.

O QR é só para quem gerencia a clínica: ele liga o número da clínica a um celular. A recepção vê só o status.

## 3. Instância travada

**Sintomas:**
- O QR não aparece, ou fica em "conectando" por minutos.
- As mensagens ficam em **enviando…**.
- Aparece "confira no celular" (envio que estourou o prazo).

**Diagnóstico:**

```bash
# estado na Evolution
curl -s -H "apikey: $PULSO_EVOLUTION_API_KEY" $PULSO_EVOLUTION_URL/instance/connectionState/pulso_<clinicId>
# estado no Pulso
psql "$DATABASE_URL" -c "SELECT provider, managed_state, managed_state_at, managed_error, managed_connect_until, managed_next_send_at, managed_last_send_at FROM wa_connections WHERE clinic_id = '<clinicId>'"
# fila de envio da clínica
psql "$DATABASE_URL" -c "SELECT state, count(*) FROM pgboss.job WHERE name = 'wa.send' AND data->>'clinicId' = '<clinicId>' GROUP BY 1"
```

**O que fazer:**

1. **Evolution diz `open` e o Pulso não:** o webhook não está chegando. Veja a seção "Logs" e confira `PULSO_EVOLUTION_WEBHOOK_BASE`. O `GET /qr` também pergunta à Evolution quando o QR está velho, então reabrir Conexões costuma bastar.
2. **Evolution diz `connecting` sem fim:**
   - Peça um QR novo pela tela (Desconectar e depois Conectar). Isso faz logout e reconnect na Evolution, troca o token e mantém a instância.
   - Se não resolver, use **Desconectar e apagar** (`wipe`): a instância e o token somem, e o próximo Conectar cria tudo de novo.
3. **Concessão presa** (`managed_connect_until` no futuro e ninguém conectando): ela vence sozinha em 90 s. Não precisa mexer.
4. **Mensagens paradas em `queued`:**
   - Com a instância fechada, o `wa.send` já falha na hora ("Não enviada: WhatsApp desconectado"). Reconectando (`connecting`), ele volta para a fila, e só a última tentativa marca "não enviada".
   - Mensagem `queued` há mais de 10 min sem job vivo vira "não enviada" na limpeza de hora em hora.
   - Para destravar já (só a mensagem presa, só da clínica, só se ainda estiver na fila):

     ```sql
     UPDATE wa_messages SET status = 'failed', error = 'Reenvie'
      WHERE id = '<messageId>' AND clinic_id = '<clinicId>' AND status = 'queued';
     ```
5. **Mensagem "confira no celular"** (`status = 'uncertain'`): o envio estourou o prazo e pode ter saído. Ela não é reenviada sozinha. Se saiu, o eco `fromMe` grava o `wa_id` e a marca como enviada. Se não saiu, o atendente manda de novo.
6. **Evolution inteira travada** (todas as clínicas):
   - Rode `docker restart pulso-evolution-dev` (no Coolify: restart do serviço).
   - As sessões ficam no volume e no banco dela, e as instâncias voltam sozinhas.
   - Confira com o smoke: `node scripts/evolution-smoke.mjs`.

## 4. Reconectar

- **Queda com `statusReason` 401** ("Sessão desconectada no celular"): alguém tirou o dispositivo no celular. Clique em **Conectar** e leia o QR de novo. A instância é reaproveitada (`EVOLUTION_CONFLICT`, depois `setWebhook` com o token novo e `connect`).
- **Queda com 440** ("conectado em outro lugar"): o mesmo número foi conectado em outro WhatsApp Web ou servidor. Reconecte e descubra quem mais está usando o número.
- **Outras quedas** (500, 503 etc.): a Evolution tenta voltar sozinha. Se a tela continuar desconectada por mais de 5 min, siga a seção "Instância travada".
- Ao reconectar, o token anterior continua valendo **até a Evolution aceitar o novo**. Isso vale mesmo se o `setWebhook` falhar ou o processo cair no meio. Depois de aceito, ele vale mais 5 min, pelo relógio do banco, para os eventos que já estavam na fila da Evolution com a URL velha.
- Se o processo cair no meio do Conectar, a limpeza de hora em hora solta a concessão vencida. Se a clínica ainda não estava no gerenciado, a limpeza também tira a marca que ocuparia um número do plano.

## 5. Banimento

**Sinais:**
- Queda com `statusReason` 403: a tela mostra "O WhatsApp recusou este número (possível bloqueio)".
- No celular aparece "Este número não está mais autorizado a usar o WhatsApp".
- Os envios falham em sequência com a instância `open`.

**O que fazer:**

1. **Não reconecte em loop:** cada tentativa com o número marcado piora.
2. **Pare os envios automáticos da clínica:** pause a IA e as regras em Conversas e Automação. A fila `wa.send` falha na hora com a instância fora do ar.
3. **Peça que a clínica abra o WhatsApp no celular** e siga "Solicitar análise". A resposta leva de horas a dias.
4. **Enquanto isso, troque de número (seção 6)** ou migre para a API oficial da Meta (`meta`, sem risco de banimento).
5. **Registre o caso:** a data, o volume de envios dos últimos dias e se havia lista fria. Isso serve para ajustar `PULSO_WA_SEND_INTERVAL_MS` e as regras de disparo.

Prevenção:
- O envio sai a 1 mensagem por segundo por instância e respeita "digitando…".
- Evite disparo em massa para quem nunca falou com a clínica.
- A tela avisa que o QR "não é oficial" (`banRisk`).

## 6. Trocar o número

1. Em **Conexões**, use **Desconectar e apagar** (`wipe`). Isso faz logout e remove `pulso_<clinicId>` na Evolution, e apaga o token. O número deixa de contar no plano.
2. Clique em **Conectar** e leia o QR com o celular do número novo.
3. As conversas antigas ficam no Pulso. As respostas dos pacientes ao número antigo não chegam mais.
4. Para sair do gerenciado (trocar para a API oficial), basta escolher o outro provedor: o Pulso faz logout e remove a instância por melhor esforço. Se a Evolution estiver fora, a troca acontece mesmo assim e a instância fica para apagar à mão:

   ```bash
   node scripts/evolution-smoke.mjs --apagar pulso_<clinicId> --forcar
   ```

## 7. Logs

- **Pulso:** linhas `[whatsapp] evolution: ...` (falha ao falar com a Evolution), `[whatsapp] evolution qr: ...`, `[whatsapp] sair do gerenciado ...` e `[whatsapp] concessao do connect ...`.
- **Fila:** `SELECT name, state, retry_count, output FROM pgboss.job WHERE name IN ('wa.inbound','wa.send') ORDER BY created_on DESC LIMIT 50`. As falhas definitivas do `wa.inbound` vão para `wa.inbound.dead`.
- **Evolution:** `docker logs -f --tail 200 pulso-evolution-dev` (nível `ERROR,WARN,INFO`; o Baileys interno em `error`).
- **Webhook recusado:** o Pulso responde 401 a token errado e 200 com `queued: 0` a evento de outra instância ou sem `instance`. Para ver se a Evolution está chamando:

  ```bash
  docker logs pulso-evolution-dev 2>&1 | grep -i webhook | tail
  ```

- **Webhook não chega ao Pulso (dev):** a Evolution roda no Docker e o Pulso no host. Use `PULSO_EVOLUTION_WEBHOOK_BASE=http://host.docker.internal:4320`. O smoke mostra se `host.docker.internal` chega ao host.

## 8. Checklist manual com celular (para o Davi)

Ainda não há um número de teste, então esta parte não foi executada. Use um chip **de teste**, nunca o da clínica. Marque cada item e anote a data.

**Preparação**
- [ ] Evolution no ar: `docker compose -f docker-compose.dev.yml --profile whatsapp up -d` e `node scripts/evolution-smoke.mjs` com tudo `ok`.
- [ ] Pulso de dev com as variáveis da seção 1 (`PULSO_SAAS=1`) e `npm run dev` + API no ar.

**Conectar**
- [ ] Em Conexões, clicar em Conectar: o QR aparece em até 5 s.
- [ ] Ler o QR com o celular de teste: a tela muda para **Conectado** e mostra o número.
- [ ] Para capturar as fixtures, conecte direto na Evolution, sem o Pulso:

  ```bash
  node scripts/evolution-smoke.mjs --manter --nome pulso_teste --qr data/qr.png --capturar data/evolution-capturas --escutar 900
  ```

  Abra `data/qr.png` e leia. O QR vence em cerca de 40 s; se vencer, rode de novo com o mesmo `--nome`. Durante os 15 min do `--escutar`, faça os testes de "Receber" e "Enviar pelo celular" abaixo. Cada evento é gravado na hora em `data/evolution-capturas/`.

**Receber** (de outro celular para o número de teste)
- [ ] Texto simples: entra em Conversas com o nome do contato.
- [ ] Texto com link (`extendedTextMessage`).
- [ ] Foto com legenda, áudio gravado na hora e PDF: os três abrem pela conversa.
- [ ] Mensagem de um contato novo que aparece como `@lid`: entra com o número real.
- [ ] Mensagem num grupo: **não** entra.

**Enviar**
- [ ] Responder pelo Pulso: mostra "enviando…", depois o ✓✓, e chega no outro celular.
- [ ] 5 mensagens seguidas pelo Pulso: chegam na ordem, com cerca de 1 s entre elas.
- [ ] Responder pelo celular de teste: entra na conversa como "Celular".
- [ ] Uma mensagem enviada pelo Pulso **não** aparece duplicada (eco `fromMe`) e a IA continua ligada na conversa.

**Quedas**
- [ ] No celular, remover o dispositivo conectado: a tela mostra "Sessão desconectada no celular".
- [ ] Reconectar lendo o QR de novo.
- [ ] Desconectar e apagar: a instância some da Evolution (`connectionState` dá 404).

**Fixtures reais** (troca as escritas pela documentação na M5-T3)
- [ ] Das capturas em `data/evolution-capturas/` (passo `--escutar` acima), copiar para `test/fixtures/evolution/`, trocando os números e nomes reais por fictícios:
  - [ ] `messages-upsert-text.json` e `messages-upsert-extended-text.json`;
  - [ ] `messages-upsert-image.json`, `messages-upsert-audio.json` e `messages-upsert-document.json` (base64 curto, de um arquivo de teste);
  - [ ] `messages-upsert-lid.json`, `messages-upsert-from-me.json` e `messages-upsert-group.json`.
- [ ] Trocar o `_origem` de cada uma para "captura real em <data>".
- [ ] Rodar `node --test test/evolution-eventos.test.mjs test/whatsapp-gerenciado.test.mjs` e ajustar o normalizador se algum campo vier diferente.

**Fim**
- [ ] Desconectar e apagar a instância de teste (ou `node scripts/evolution-smoke.mjs --apagar pulso_teste`).
- [ ] `docker compose -f docker-compose.dev.yml --profile whatsapp stop evolution evolution-postgres`.
